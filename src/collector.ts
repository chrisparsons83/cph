import { isDeepStrictEqual, parseArgs } from 'node:util';

import { claudeConfigDir, readClaudeActivity } from './claude-transcripts.js';
import { classifyCommits, localCommits, readGitCommitOutputs, type Commit, type ObservedCommits } from './commits.js';
import type { Harness } from './config.js';
import { dshHome, readDshActivity } from './dsh-sessions.js';
import type { CommandContext } from './end-commands.js';
import { findPr, type PrSnapshot } from './prs.js';
import { project, type ProjectedAttempt } from './projection.js';
import { EventStore, type StoredEvent } from './store.js';
import type { ActivityWindow, HarnessActivity, RouteDrift, TokenBucket } from './transcripts.js';

/** The collector source each Harness's snapshot names. */
const HARNESS_SOURCE: Record<Harness, string> = {
  'claude-code': 'claude-transcripts',
  'dsh-tui': 'dsh-sessions',
};

/** Bumped whenever what a snapshot holds, or how it is worked out, changes. */
export const COLLECTOR_VERSION = 2;

/** An Attempt that hasn't ended and has had no activity for this long needs `cph mark`. */
export const STALE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

export interface ObservedEvent {
  type: 'attempt.observed';
  attempt: string;
  collector: { version: number; sources: string[] };
  transcripts: Array<{ path: string; sha256: string; copiedTo: string; subagent: boolean }>;
  startedAt: string | null;
  lastActivityAt: string | null;
  humanTurns: number;
  commandTurns: number;
  followUpTurns: number;
  /** The Attempt branch's commits, split into Harness commits and Hand commits. */
  commits: ObservedCommits;
  /** The PR linked to the Attempt, or null while none is open. */
  pr: PrSnapshot | null;
  tokens: TokenBucket[];
  notionalCostUSD: number;
  routeDrift: RouteDrift[];
}

export interface SweepResult {
  /** Attempts that got a new snapshot; an unchanged one is not written again. */
  collected: string[];
  /** Not ended, and no activity for three days. */
  stale: Array<{ attempt: string; ticket: string; lastActivityAt: string }>;
}

/**
 * Collects every Attempt that isn't Settled (or every Attempt with `all`), then lists the
 * open Attempts that have gone quiet. Claude Code and dsh-tui Attempts both have a collector.
 */
export function sweep(store: EventStore, env: NodeJS.ProcessEnv, options: { all?: boolean } = {}): SweepResult {
  const now = new Date();
  const events = store.readEvents();
  const { attempts } = project(events);
  const result: SweepResult = { collected: [], stale: [] };

  for (const attempt of attempts) {
    let lastActivityAt = lastActivity(attempt);
    if (options.all === true || !attempt.settled) {
      const collected = collectAttempt(store, attempts, attempt, env);
      if (collected?.written === true) {
        result.collected.push(attempt.id);
      }
      lastActivityAt = collected?.snapshot.lastActivityAt ?? lastActivityAt;
    }
    if (attempt.open && now.getTime() - Date.parse(lastActivityAt) >= STALE_AFTER_MS) {
      result.stale.push({ attempt: attempt.id, ticket: attempt.ticket, lastActivityAt });
    }
  }
  return result;
}

/** Collects one Attempt by id, as the wrapper does right after the end menu. */
export function collectOne(store: EventStore, env: NodeJS.ProcessEnv, attemptId: string): ObservedEvent | null {
  const { attempts } = project(store.readEvents());
  const attempt = attempts.find((candidate) => candidate.id === attemptId);
  return attempt === undefined ? null : (collectAttempt(store, attempts, attempt, env)?.snapshot ?? null);
}

/**
 * Writes a whole `attempt.observed` snapshot, copying the transcripts into `blobs/`. Nothing
 * is written when the snapshot matches the newest one already in the log.
 */
function collectAttempt(
  store: EventStore,
  attempts: readonly ProjectedAttempt[],
  attempt: ProjectedAttempt,
  env: NodeJS.ProcessEnv,
): { snapshot: ObservedEvent; written: boolean } | null {
  const harness = attempt.route?.harness;
  if (harness !== 'claude-code' && harness !== 'dsh-tui') {
    return null;
  }
  const worktree = attempt.started['worktree'];
  const activity =
    typeof worktree === 'string'
      ? readActivity(harness, attempt, {
          worktree,
          from: new Date(attempt.started.ts),
          until: nextStartOnPath(attempts, attempt, worktree),
          route: attempt.route,
        }, env)
      : null;
  const files = activity?.files ?? [];
  const path = typeof worktree === 'string' ? worktree : null;
  const branch = typeof attempt.started['branch'] === 'string' ? attempt.started['branch'] : null;
  const lookup = findPr({ repo: attempt.repo, branch, files, cwd: path ?? process.cwd(), env });
  const commits = classifyCommits(lookup?.commits ?? localCommitsFor(attempt, path, env), readGitCommitOutputs(files));

  const snapshot: ObservedEvent = {
    type: 'attempt.observed',
    attempt: attempt.id,
    collector: { version: COLLECTOR_VERSION, sources: [HARNESS_SOURCE[harness], 'git', 'github'] },
    transcripts: files.map((file) => {
      const sha256 = store.putBlob(file.content);
      return { path: file.path, sha256, copiedTo: `blobs/${sha256}.zst`, subagent: file.subagent };
    }),
    startedAt: activity?.startedAt ?? null,
    lastActivityAt: activity?.lastActivityAt ?? null,
    humanTurns: activity?.humanTurns ?? 0,
    commandTurns: activity?.commandTurns ?? 0,
    followUpTurns: activity?.followUpTurns ?? 0,
    commits,
    pr: lookup?.pr ?? null,
    tokens: activity?.tokens ?? [],
    notionalCostUSD: activity?.notionalCostUSD ?? 0,
    routeDrift: activity?.routeDrift ?? [],
  };

  const unchanged = attempt.observed !== null && isDeepStrictEqual(withoutEnvelope(attempt.observed), snapshot);
  if (!unchanged) {
    store.append(snapshot);
  }
  return { snapshot, written: !unchanged };
}

/** Reads the Attempt's Harness logs; each Harness decides where its home is. */
function readActivity(
  harness: Harness,
  attempt: ProjectedAttempt,
  window: Omit<ActivityWindow, 'home'>,
  env: NodeJS.ProcessEnv,
): HarnessActivity {
  switch (harness) {
    case 'claude-code':
      return readClaudeActivity({ ...window, home: claudeConfigDirFor(attempt, env) });
    case 'dsh-tui':
      return readDshActivity({ ...window, home: dshHome(env) });
  }
}

/**
 * Where a Claude Attempt's transcripts landed: the config dir recorded at launch, since a
 * profile can move it away from the environment's default.
 */
function claudeConfigDirFor(attempt: ProjectedAttempt, env: NodeJS.ProcessEnv): string {
  const launch = (attempt.started['launch'] ?? {}) as { claudeConfigDir?: unknown };
  return typeof launch.claudeConfigDir === 'string' ? launch.claudeConfigDir : claudeConfigDir(env);
}

/** The next Attempt that started in the same worktree path ends this one's window. */
function nextStartOnPath(
  attempts: readonly ProjectedAttempt[],
  attempt: ProjectedAttempt,
  worktree: string,
): Date | null {
  const later = attempts
    .filter(
      (other) =>
        other.id !== attempt.id && other.started['worktree'] === worktree && other.started.ts > attempt.started.ts,
    )
    .map((other) => other.started.ts)
    .sort();
  return later[0] === undefined ? null : new Date(later[0]);
}

function lastActivity(attempt: ProjectedAttempt): string {
  const observed = attempt.observed?.['lastActivityAt'];
  return typeof observed === 'string' ? observed : attempt.started.ts;
}

/**
 * The Attempt's commits from its branch against the recorded base. Used when there is no PR,
 * or when GitHub didn't return the PR's commit list.
 */
function localCommitsFor(
  attempt: ProjectedAttempt,
  worktree: string | null,
  env: NodeJS.ProcessEnv,
): Commit[] {
  const base = attempt.started['base'];
  const baseSha =
    typeof base === 'object' && base !== null && typeof (base as { sha?: unknown }).sha === 'string'
      ? (base as { sha: string }).sha
      : null;
  if (baseSha === null || worktree === null) {
    return [];
  }
  const branch = typeof attempt.started['branch'] === 'string' ? attempt.started['branch'] : 'HEAD';
  return localCommits({ cwd: worktree, env, baseSha, branch });
}

function withoutEnvelope(event: StoredEvent): Record<string, unknown> {
  const { v: _v, id: _id, ts: _ts, ...rest } = event;
  return rest;
}

/** `cph collect [--all]`. */
export function runCollect(args: string[], context: CommandContext): number {
  const { values } = parseArgs({ args, strict: true, options: { all: { type: 'boolean' } } });
  const store = new EventStore({ env: context.env });
  const result = sweep(store, context.env, { all: values.all === true });

  const count = result.collected.length;
  context.stdout.write(`${count} new snapshot${count === 1 ? '' : 's'}\n`);
  if (result.stale.length > 0) {
    context.stdout.write('Not ended and quiet for 3 days; record how they ended:\n');
    for (const item of result.stale) {
      context.stdout.write(
        `  ${item.attempt}  ${item.ticket}  last activity ${item.lastActivityAt.slice(0, 10)}\n    cph mark ${item.attempt} --reason <done|escalated|abandoned>\n`,
      );
    }
  }
  return 0;
}
