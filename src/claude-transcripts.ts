import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import { homeDirectory } from './home.js';
import type { QuotaWindow } from './quota.js';
import {
  addTokens,
  emptyActivity,
  hourOf,
  isResumeMessage,
  parseJsonLines,
  FinishedTracker,
  ReviewResultTracker,
  RouteDriftTracker,
  sortedTokens,
  touchActivity,
  type ActivityWindow,
  type HarnessActivity,
  type RateLimitHit,
  type SavedConversation,
  type TokenBucket,
} from './transcripts.js';

/**
 * Reads what a Claude Code Attempt left in `<config>/projects/<worktree folder>/`: every
 * top-level session file (a `/clear` starts a new one) and its subagent files. Only records
 * inside the Attempt's time window count.
 */

/** `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export function claudeConfigDir(env: NodeJS.ProcessEnv): string {
  const explicit = env['CLAUDE_CONFIG_DIR'];
  return explicit !== undefined && explicit.trim() !== '' ? explicit : join(homeDirectory(env), '.claude');
}

/** Claude Code names a project folder after the cwd with every non-alphanumeric character as `-`. */
/** Claude names each session's transcript file after its session ID. */
export function claudeSessionId(transcriptPath: string): string {
  return basename(transcriptPath, '.jsonl');
}

export function projectFolder(configDir: string, worktree: string): string {
  return join(configDir, 'projects', worktree.replace(/[^a-zA-Z0-9]/g, '-'));
}

type TranscriptRecord = Record<string, unknown>;

export function readClaudeActivity(window: ActivityWindow): HarnessActivity {
  const activity = emptyActivity();
  const buckets = new Map<string, TokenBucket>();
  const seenMessages = new Set<string>();
  const assistantRecords: TranscriptRecord[] = [];
  const reviewResult = new ReviewResultTracker();
  const finished = new FinishedTracker(activity);

  const countTokens = (record: TranscriptRecord): void => {
    const message = assistantMessage(record);
    if (message === null || seenMessages.has(message.id)) return;
    seenMessages.add(message.id);
    addTokens(buckets, hourOf(Date.parse(record['timestamp'] as string)), message.model, {
      inputMiss: message.usage.input_tokens,
      inputHit: message.usage.cache_read_input_tokens,
      cacheWrite: message.usage.cache_creation_input_tokens,
      output: message.usage.output_tokens,
    });
  };

  const inWindow = (record: TranscriptRecord): boolean => isInWindow(record, window);

  const folder = projectFolder(window.home, window.worktree);
  for (const session of sessionFiles(folder)) {
    if (window.sessionIds != null && !window.sessionIds.includes(claudeSessionId(session))) {
      continue;
    }
    const content = readFileSync(session, 'utf8');
    const records = parseJsonLines(content).filter(inWindow);
    const subagents = subagentFiles(session)
      .map((path) => ({ path, content: readFileSync(path, 'utf8') }))
      .map((file) => ({ ...file, records: parseJsonLines(file.content).filter(inWindow) }))
      .filter((file) => file.records.length > 0);
    if (records.length === 0 && subagents.length === 0) {
      continue;
    }

    activity.files.push({ path: session, content, subagent: false });
    activity.notionalCostUSD += lastCostState(content);
    for (const record of records) {
      touchActivity(activity, record['timestamp'] as string);
      countTokens(record);
      if (assistantMessage(record) !== null) {
        assistantRecords.push(record);
        reviewResult.apply(record['timestamp'] as string, messageText(record));
        finished.assistant(record['timestamp'] as string, messageText(record));
      }
      const hit = rateLimitHit(record);
      if (hit !== null) activity.rateLimitHits.push(hit);
      if (isHumanTurn(record)) {
        activity.humanTurns += 1;
        finished.human(record['timestamp'] as string);
        if (isCommand(record)) activity.commandTurns += 1;
      }
    }
    for (const file of subagents) {
      activity.files.push({ path: file.path, content: file.content, subagent: true });
      for (const record of file.records) {
        touchActivity(activity, record['timestamp'] as string);
        countTokens(record);
      }
    }
  }

  activity.tokens = sortedTokens(buckets);
  activity.notionalCostUSD = Math.round(activity.notionalCostUSD * 1e6) / 1e6;

  const drift = new RouteDriftTracker(window.route);
  const ordered = [...assistantRecords].sort((a, b) =>
    String(a['timestamp']).localeCompare(String(b['timestamp'])),
  );
  for (const record of ordered) {
    drift.apply(
      record['timestamp'] as string,
      assistantMessage(record)?.model,
      typeof record['effort'] === 'string' ? record['effort'] : undefined,
    );
  }
  activity.routeDrift = drift.drift;
  activity.rateLimitHits.sort((a, b) => a.at.localeCompare(b.at));
  activity.reviewResult = reviewResult.result;

  activity.followUpTurns = Math.max(0, activity.humanTurns - activity.commandTurns - 1);
  return activity;
}

function isInWindow(record: TranscriptRecord, window: Pick<ActivityWindow, 'from' | 'until'>): boolean {
  const at = typeof record['timestamp'] === 'string' ? Date.parse(record['timestamp']) : Number.NaN;
  if (Number.isNaN(at)) {
    return false;
  }
  return at >= window.from.getTime() && (window.until === null || at < window.until.getTime());
}

/** Every top-level conversation with a message inside the window, in no particular order. */
export function claudeConversations(window: Omit<ActivityWindow, 'route' | 'sessionIds'>): SavedConversation[] {
  return sessionFiles(projectFolder(window.home, window.worktree)).flatMap((path) => {
    const records = parseJsonLines(readFileSync(path, 'utf8'));
    const messages = records.filter(
      (record) => (record['type'] === 'user' || record['type'] === 'assistant') && isInWindow(record, window),
    );
    if (messages.length === 0) return [];
    const opening = records.find(isHumanTurn);
    return [
      {
        id: claudeSessionId(path),
        startedAt: records.map((record) => record['timestamp']).find((at) => typeof at === 'string') ?? (messages[0]?.['timestamp'] as string),
        lastActivityAt: messages.map((record) => record['timestamp'] as string).reduce((last, at) => (at > last ? at : last)),
        opening: opening === undefined ? null : messageText(opening),
        after: records.flatMap(derivedFrom),
      },
    ];
  });
}

/** Claude Code names the session a `/clear` left in a `derived-from` record of the new one. */
function derivedFrom(record: TranscriptRecord): string[] {
  const sessions = record['type'] === 'derived-from' ? record['sessions'] : null;
  if (!Array.isArray(sessions)) return [];
  return sessions.flatMap((session: unknown) => {
    const id = typeof session === 'object' && session !== null ? (session as { id?: unknown }).id : null;
    return typeof id === 'string' ? [id] : [];
  });
}

/**
 * Claude Code records a stopped request as a synthetic assistant message flagged as an API
 * error; a usage limit has `error: "rate_limit"` or says so in its text. Other API errors don't count.
 */
function rateLimitHit(record: TranscriptRecord): RateLimitHit | null {
  if (record['type'] !== 'assistant' || record['isApiErrorMessage'] !== true) return null;
  const text = messageText(record);
  if (record['error'] !== 'rate_limit' && !/limit reached|hit your .{0,20}limit|usage limit/i.test(text)) {
    return null;
  }
  return { at: record['timestamp'] as string, window: limitWindow(text), source: 'transcript' };
}

function limitWindow(text: string): QuotaWindow | null {
  if (/week|7[- ]?day|opus limit/i.test(text)) return 'sevenDay';
  if (/session|5[- ]?hour|five[- ]hour/i.test(text)) return 'fiveHour';
  return null;
}

interface Usage {
  input_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  output_tokens: number;
}

/** A real API response; Claude Code's `<synthetic>` error records carry no usage. */
function assistantMessage(record: TranscriptRecord): { id: string; model: string; usage: Usage } | null {
  if (record['type'] !== 'assistant') return null;
  const message = record['message'];
  if (typeof message !== 'object' || message === null) return null;
  const { id, model, usage } = message as { id?: unknown; model?: unknown; usage?: unknown };
  if (typeof id !== 'string' || typeof model !== 'string' || model === '<synthetic>') return null;
  if (typeof usage !== 'object' || usage === null) return null;
  const field = (name: keyof Usage): number => {
    const value = (usage as Record<string, unknown>)[name];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };
  return {
    id,
    model,
    usage: {
      input_tokens: field('input_tokens'),
      cache_read_input_tokens: field('cache_read_input_tokens'),
      cache_creation_input_tokens: field('cache_creation_input_tokens'),
      output_tokens: field('output_tokens'),
    },
  };
}

/** `cost-state` records hold the session's running total, so the last one is the session's cost. */
function lastCostState(content: string): number {
  let total = 0;
  for (const record of parseJsonLines(content)) {
    if (record['type'] === 'cost-state' && typeof record['totalCostUSD'] === 'number') {
      total = record['totalCostUSD'];
    }
  }
  return total;
}

function sessionFiles(folder: string): string[] {
  if (!existsSync(folder)) {
    return [];
  }
  return readdirSync(folder)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()
    .map((name) => join(folder, name))
    .filter((path) => statSync(path).isFile());
}

function subagentFiles(session: string): string[] {
  const directory = join(session.slice(0, -'.jsonl'.length), 'subagents');
  if (!existsSync(directory)) {
    return [];
  }
  return readdirSync(directory)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()
    .map((name) => join(directory, name));
}

/** A turn the human took. cph's own Resume message is logged as one, but is not. */
function isHumanTurn(record: TranscriptRecord): boolean {
  const origin = record['origin'];
  return (
    record['type'] === 'user' &&
    typeof origin === 'object' &&
    origin !== null &&
    (origin as { kind?: unknown }).kind === 'human' &&
    !isResumeMessage(messageText(record))
  );
}

/** A slash command (skill invocation or local command) or a `!` shell command, not a request for work. */
function isCommand(record: TranscriptRecord): boolean {
  const text = messageText(record).trimStart();
  return /^<(command-message|command-name|local-command-[a-z]+|bash-input)>/.test(text);
}

function messageText(record: TranscriptRecord): string {
  const message = record['message'];
  if (typeof message !== 'object' || message === null) return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block: unknown) =>
        typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text'
          ? String((block as { text?: unknown }).text ?? '')
          : '',
      )
      .join('\n');
  }
  return '';
}
