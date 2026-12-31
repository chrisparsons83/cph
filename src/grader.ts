import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

import { sweep } from './collector.js';
import { configFromEnv, type RouteChoice } from './config.js';
import type { CommandContext } from './end-commands.js';
import { CphError, messageOf } from './errors.js';
import { runCommand } from './exec.js';
import { applyClaudeProfile, findRealBinary } from './harness.js';
import { record } from './json.js';
import { awaitsGrading, handCommitCount, needsGrading,prState, project, transcriptsOf, type ProjectedAttempt } from './projection.js';
import { observeQuota, readSamples, type ObservedQuota } from './quota.js';
import { EventStore, sha256 } from './store.js';
import { plural } from './text.js';
import { addTokens, hourOf, isResumeMessage, RESUME_MESSAGE, sortedTokens, parseJsonLines, type TokenBucket } from './transcripts.js';
import {
  CONFIDENCES,
  GRADER_BLAMES,
  GRADER_PROMPT_VERSION,
  GRADES,
  parseJudgement,
  type GraderVerdictEvent,
} from './verdict.js';

/**
 * The Grader: an LLM reads each gradable Attempt's transcript and gives its own Grade and Blame.
 * Its verdicts sit beside Grade v1 and my Blame and never replace either.
 */

/** What `claude -p --json-schema` is held to. */
export const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    grade: { type: 'string', enum: GRADES },
    blame: { type: 'string', enum: GRADER_BLAMES },
    reason: { type: 'string', description: 'One line: why this Grade and Blame.' },
    confidence: { type: 'string', enum: CONFIDENCES },
  },
  required: ['grade', 'blame', 'reason', 'confidence'],
  additionalProperties: false,
} as const;

/** Over this, a transcript is cut in the middle: the start says what was asked, the end how it went. */
const MAX_TRANSCRIPT_CHARS = 150_000;
/** One tool call's input or result is cut to this. */
const MAX_TOOL_CHARS = 300;
/** A grader call reads a whole transcript, so it gets far longer than a helper command. */
const CALL_TIMEOUT_MS = 10 * 60 * 1000;

export interface GraderRunEvent {
  type: 'grader.run';
  run: string;
  route: RouteChoice;
  promptVersion: number;
  /** The Attempts this run wrote a verdict for. */
  attempts: string[];
  tokens: TokenBucket[];
  /** Claude's own `total_cost_usd`, summed: a size measure, never dollars. */
  notionalCostUSD: number;
  /**
   * The Claude quota across the run, from the status line's samples. `claude -p` runs no status
   * line, so a window stays null unless some other session sampled it after the run began.
   */
  quota: ObservedQuota;
}

/** What a run's calls used, summed as they land. */
interface RunSpend {
  buckets: Map<string, TokenBucket>;
  notionalCostUSD: number;
  sessions: string[];
}

/** `cph grade [<id>]`: grades every Attempt that needs it, or the one named, in one batch. */
export function runGrade(args: string[], context: CommandContext): number {
  const { positionals } = parseArgs({ args, options: {}, strict: true, allowPositionals: true });
  if (positionals.length > 1) {
    throw new CphError('give one Attempt id, or none to grade every Attempt that needs it');
  }
  const [only] = positionals;
  const config = configFromEnv(context.env);
  const store = new EventStore({ env: context.env });
  // Grade from complete snapshots, never stale ones.
  sweep(store, context.env);

  const { attempts } = project(store.readEvents());
  const pending = (only === undefined ? attempts : [gradableAttempt(attempts, only)]).filter(needsGrading);
  const withTranscript = pending.filter(awaitsGrading);
  const skipped = pending.length - withTranscript.length;
  if (withTranscript.length === 0) {
    context.stdout.write(`Nothing to grade${skipped > 0 ? ` (${plural(skipped, 'gradable Attempt')} with no transcript)` : ''}\n`);
    return 0;
  }

  const env = applyClaudeProfile(context.env);
  const claude = findRealBinary('claude', process.argv[1] ?? '', env);
  const run = `run_${randomUUID()}`;
  const startedAt = new Date();
  const graded: string[] = [];
  const failures: string[] = [];
  const spend: RunSpend = { buckets: new Map(), notionalCostUSD: 0, sessions: [] };

  for (const attempt of withTranscript) {
    let output: Record<string, unknown>;
    try {
      const result = runCommand(claude, graderArgs(config.grader), {
        // The store, not a worktree: the grader's session must never be collected as an Attempt's.
        cwd: store.paths.home,
        env,
        input: graderPrompt(store, attempt),
        timeoutMs: CALL_TIMEOUT_MS,
      });
      output = record(JSON.parse(result.stdout));
    } catch (error) {
      failures.push(`${attempt.id}: ${messageOf(error)}`);
      continue;
    }
    tallySpend(spend, output);

    const judgement = parseJudgement(output['structured_output']);
    if (judgement === null) {
      failures.push(`${attempt.id}: the grader's answer did not match the verdict schema`);
      continue;
    }
    const event: GraderVerdictEvent = {
      type: 'grader.verdict',
      attempt: attempt.id,
      run,
      ...judgement,
      promptVersion: GRADER_PROMPT_VERSION,
      transcriptSha256: sha256(transcriptsOf(attempt).map((file) => file.sha256).join('\n')),
    };
    // Written as each one lands, so a later failure keeps what was already paid for.
    store.append(event);
    graded.push(attempt.id);
  }

  // One per batch, even when every call failed: a failed call can still have used quota.
  const runEvent: GraderRunEvent = {
    type: 'grader.run',
    run,
    route: config.grader,
    promptVersion: GRADER_PROMPT_VERSION,
    attempts: graded,
    tokens: sortedTokens(spend.buckets),
    notionalCostUSD: spend.notionalCostUSD,
    quota: runQuota(store, startedAt, spend.sessions),
  };
  store.append(runEvent);

  context.stdout.write(`Graded ${plural(graded.length, 'Attempt')} (~$${spend.notionalCostUSD.toFixed(2)} notional)\n`);
  if (skipped > 0) {
    context.stdout.write(`Skipped ${plural(skipped, 'gradable Attempt')} with no transcript\n`);
  }
  if (failures.length > 0) {
    context.stderr.write(`Could not grade:\n${failures.map((line) => `  ${line}\n`).join('')}`);
    return 1;
  }
  return 0;
}

/** The Attempt named on the command line, refused when there is no such one or it can't be judged yet. */
function gradableAttempt(attempts: readonly ProjectedAttempt[], id: string): ProjectedAttempt {
  const attempt = attempts.find((candidate) => candidate.id === id);
  if (attempt === undefined) {
    throw new CphError(`no Attempt ${id} in the event log`);
  }
  if (!attempt.gradable) {
    throw new CphError(`Attempt ${id} can't be graded yet: it must be escalated, abandoned, or done with its PR merged`);
  }
  return attempt;
}

/** Adds one `claude -p --output-format json` result's cost, session and per-model tokens. */
function tallySpend(spend: RunSpend, output: Record<string, unknown>): void {
  if (typeof output['total_cost_usd'] === 'number') spend.notionalCostUSD += output['total_cost_usd'];
  if (typeof output['session_id'] === 'string') spend.sessions.push(output['session_id']);
  for (const [model, usage] of Object.entries(record(output['modelUsage']))) {
    const counts = record(usage);
    const count = (field: string): number => (typeof counts[field] === 'number' ? counts[field] : 0);
    addTokens(spend.buckets, hourOf(Date.now()), model, {
      inputMiss: count('inputTokens'),
      inputHit: count('cacheReadInputTokens'),
      cacheWrite: count('cacheCreationInputTokens'),
      output: count('outputTokens'),
    });
  }
}

/**
 * The quota across the run. With no sample taken since the run began, the last earlier reading
 * would pass for both ends and read as nothing used, so each window is left unmeasured instead.
 */
function runQuota(store: EventStore, startedAt: Date, sessions: string[]): ObservedQuota {
  const samples = readSamples(store);
  const quota = observeQuota(samples, {
    from: startedAt,
    lastActivityAt: new Date(),
    until: null,
    ownSessions: sessions,
    transcriptHits: [],
  });
  const sampledSince = samples.some((sample) => Date.parse(sample.timestamp) >= startedAt.getTime());
  return sampledSince ? quota : { ...quota, fiveHour: null, sevenDay: null };
}

function graderArgs(route: RouteChoice): string[] {
  return [
    '-p',
    '--model',
    route.model,
    '--effort',
    route.effort,
    '--output-format',
    'json',
    '--json-schema',
    JSON.stringify(VERDICT_SCHEMA),
    // Reading the transcript it is given is all the grader does.
    '--tools',
    '',
    '--no-session-persistence',
  ];
}

const INSTRUCTIONS = `You grade one Attempt: one run of an AI coding agent against one Ticket. Judge from the transcript how much of the human it took, and why the human had to step in.

Grade:
- clean: the agent did the work with no real help; routine commands from the human don't count.
- assisted: it got there, but the human had to steer, correct or finish part of the work.
- failed: it didn't get there; the Attempt was escalated to a higher Tier or abandoned.

Blame (why the human had to step in; none when they didn't):
- route: the model wasn't up to the work.
- spec: the Ticket was unclear, wrong or missing something the agent needed.
- environment: skills, tooling, the repo or the machine got in the way.
- none: nothing went wrong that needed the human.

Give a one-line reason, and confidence low when the transcript doesn't settle it.`;

/** The prompt one Attempt is graded from: the facts the transcript can't show, the spec, then the transcript. */
function graderPrompt(store: EventStore, attempt: ProjectedAttempt): string {
  const spec = record(attempt.started['spec']);
  const hand = attempt.observed === null ? 0 : handCommitCount(attempt.observed);
  const facts = [
    `Ticket: ${attempt.ticket}${typeof spec['title'] === 'string' ? ` "${spec['title']}"` : ''}`,
    `Kind: ${attempt.kind ?? 'unknown'}`,
    `Model: ${attempt.route.model} (effort ${attempt.route.effort})`,
    `How it ended: ${attempt.endReason ?? 'unknown'}`,
    `PR: ${prState(attempt) ?? 'none'}`,
    `Commits the human made by hand on the branch: ${hand}`,
  ];
  const body = typeof spec['bodySha256'] === 'string' ? blobOrNull(store, spec['bodySha256']) : null;
  const transcripts = transcriptsOf(attempt).map((file) => {
    const content = blobOrNull(store, file.sha256) ?? '';
    return `=== ${file.subagent ? 'subagent ' : ''}transcript ${file.path} ===\n${condense(content)}`;
  });
  return [
    INSTRUCTIONS,
    '## The Attempt',
    facts.join('\n'),
    '## The Ticket\'s spec',
    body ?? '(not stored)',
    '## The transcript',
    cutMiddle(transcripts.join('\n\n'), MAX_TRANSCRIPT_CHARS),
  ].join('\n\n');
}

function blobOrNull(store: EventStore, hash: string): string | null {
  try {
    return store.readBlob(hash);
  } catch {
    return null;
  }
}

/**
 * A transcript as readable lines: what the human and the agent said, and each tool call and
 * result cut short. A record from a Harness this doesn't know is kept as cut-short JSON.
 */
function condense(content: string): string {
  const lines: string[] = [];
  for (const row of parseJsonLines(content)) {
    const type = row['type'];
    const message = record(row['message']);
    if (type === 'user') {
      const who = record(row['origin'])['kind'] === 'human' ? 'human' : 'user';
      for (const block of blocksOf(message['content'])) {
        if (block['type'] === 'text' && typeof block['text'] === 'string') {
          // cph's Resume message is logged as the human's, but they did nothing.
          lines.push(`[${isResumeMessage(block['text']) ? 'cph' : who}] ${block['text']}`);
        }
        if (block['type'] === 'tool_result') lines.push(`[tool result] ${cut(textOf(block['content']), MAX_TOOL_CHARS)}`);
      }
    } else if (type === 'assistant') {
      for (const block of blocksOf(message['content'])) {
        if (block['type'] === 'text' && typeof block['text'] === 'string') lines.push(`[agent] ${block['text']}`);
        if (block['type'] === 'tool_use') {
          lines.push(`[tool call] ${String(block['name'])} ${cut(JSON.stringify(block['input'] ?? {}), MAX_TOOL_CHARS)}`);
        }
      }
    } else if (type === 'system' && typeof row['content'] === 'string') {
      lines.push(`[system] ${cut(row['content'], MAX_TOOL_CHARS)}`);
    } else if (!('sessionId' in row)) {
      // Claude Code's bookkeeping records carry a session ID; anything else is another Harness's.
      const line = JSON.stringify(row);
      lines.push(type === 'user/message' && line.includes(RESUME_MESSAGE) ? `[cph] ${RESUME_MESSAGE}` : cut(line, MAX_TOOL_CHARS));
    }
  }
  return lines.join('\n');
}

function blocksOf(content: unknown): Array<Record<string, unknown>> {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content.map(record) : [];
}

function textOf(content: unknown): string {
  return blocksOf(content)
    .map((block) => (typeof block['text'] === 'string' ? block['text'] : ''))
    .join(' ');
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function cutMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.4);
  const tail = max - head;
  return `${text.slice(0, head)}\n[… ${text.length - max} characters cut …]\n${text.slice(-tail)}`;
}
