import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';

import type { RouteChoice } from './config.js';
import { CphError, messageOf } from './errors.js';
import type { ScoreSource, Size } from './router.js';
import { createAtomically, writeAtomically, type EventStore } from './store.js';

/** Version of the pending-launch file schema, independent of the Ladder config version. */
export const PENDING_LAUNCH_VERSION = 1;

export type BuildKind = 'implement';

export const BUILD_KINDS: readonly BuildKind[] = ['implement'];

/** What an Attempt in the event log may have run: `diagnose` was a Build kind before it became a Planning session. */
export type AttemptKind = BuildKind | 'diagnose';

export const ATTEMPT_KINDS: readonly AttemptKind[] = [...BUILD_KINDS, 'diagnose'];

/** How a launch asked for the old Diagnose Build kind is refused. */
export const DIAGNOSE_NOT_A_BUILD_KIND =
  'diagnose is no longer a Build kind: it is a Planning session, started with Diagnose on a Planning card in cph ui';

/** The Router fields, and its pick, as they stood when the launch was planned. */
export interface PlannedRouter {
  size: Size | null;
  verifiable: boolean | null;
  source: ScoreSource;
  pick: { tier: string; route: RouteChoice };
}

export interface PendingSpec {
  title: string;
  bodySha256: string;
  issueUpdatedAt: string;
}

/**
 * How long a launched Retro session or Walkthrough holds off a second one while it waits for its
 * tab. A tab opens in seconds, so an older record is one nothing is going to pick up.
 */
const WAITING_LAUNCH_MS = 5 * 60 * 1000;

/** Whether a pending record is still waiting for its tab, rather than stranded. */
export function stillWaiting(record: { ts: string }, now = Date.now()): boolean {
  return now - Date.parse(record.ts) < WAITING_LAUNCH_MS;
}

/**
 * One planned launch, written before Orca creates the worktree, or opens a tab in the one the
 * Ticket's grill or diagnosis left. The wrapper treats its presence as the only reason to route a launch.
 */
export interface PendingLaunch {
  v: number;
  id: string;
  ts: string;
  /** `owner/repo#N` for a launch into a new worktree, else `attempt:<path>`; see `pendingAttemptKey`. */
  key: string;
  kind: BuildKind;
  project: { repo: string };
  issue: number | null;
  spec: PendingSpec;
  route: RouteChoice;
  /** The Tier that will run, or null for an Off-Ladder Route. */
  tier: string | null;
  ladderVersion: number;
  router: PlannedRouter;
  tags: string[];
  override: boolean;
  note: string | null;
  prevAttempt: string | null;
  escalation: { fromTier: string; toTier: string } | null;
  /** The note an escalating human left, which is also in the prompt; null when there was none. */
  escalationNote: string | null;
  prompt: string;
  /** The existing worktree the Attempt starts in; null when Orca creates one. */
  worktree: string | null;
}

/**
 * One planned Review, written before Orca opens its tab in the Attempt's worktree. It names
 * the Attempt it reviews and is keyed by that worktree, never by the Ticket.
 */
export interface PendingReview {
  v: number;
  id: string;
  ts: string;
  /** `review:<worktree path>`; see `pendingReviewKey`. */
  key: string;
  kind: 'review';
  /** The Attempt this Review reviews. */
  attempt: string;
  project: { repo: string };
  issue: number;
  worktree: string;
  route: RouteChoice;
  /** The Tier that will run. A Review always runs a Ladder Tier. */
  tier: string;
  ladderVersion: number;
  router: PlannedRouter;
  tags: string[];
  override: boolean;
  prompt: string;
}

/** The kinds of Planning session the page starts. */
export type PlanningKind = 'grill' | 'triage' | 'wayfinder' | 'diagnose';

export const PLANNING_KINDS: readonly PlanningKind[] = ['grill', 'triage', 'wayfinder', 'diagnose'];

export function isPlanningKind(value: unknown): value is PlanningKind {
  return (PLANNING_KINDS as readonly unknown[]).includes(value);
}

/** Whether a session's worktree becomes its Ticket's, so the next Attempt opens in it (ADR 0003). */
export function ownsTicketWorktree(kind: PlanningKind | null): boolean {
  return kind === 'grill' || kind === 'diagnose';
}

/**
 * One planned Planning session, written before Orca opens its terminal. It always runs the
 * fixed Planning Route, so it carries no Router fields.
 */
export interface PendingSession {
  v: number;
  id: string;
  ts: string;
  /** `owner/repo#N` for a session about one issue (a Ticket or a Wayfinder ticket), else `worktree:<path>`; see `pendingWorktreeKey`. */
  key: string;
  kind: PlanningKind;
  project: { repo: string };
  /** The issue the session is about: the wayfinder ticket, the issue triaged, or null. */
  issue: number | null;
  route: RouteChoice;
  prompt: string;
}

/**
 * One planned Retro session, written before Orca opens its terminal in a fresh worktree. It names
 * the Attempt it is about and runs the fixed Planning Route.
 */
export interface PendingRetro {
  v: number;
  id: string;
  ts: string;
  /** `worktree:<path>`; see `pendingWorktreeKey`. */
  key: string;
  kind: 'retro';
  /** The Retro candidate whose transcripts the session reviews. */
  attempt: string;
  project: { repo: string };
  /** That Attempt's Ticket. */
  issue: number;
  route: RouteChoice;
  prompt: string;
}

/**
 * One planned Walkthrough, written before Orca opens its terminal in a fresh worktree linked to the
 * Outside PR it reviews. It runs the fixed Planning Route.
 */
export interface PendingWalkthrough {
  v: number;
  id: string;
  ts: string;
  /** `worktree:<path>`; see `pendingWorktreeKey`. */
  key: string;
  kind: 'walkthrough';
  project: { repo: string };
  /** The Outside PR's number. */
  pr: number;
  /** The PR's head commit when the Walkthrough was launched. */
  head: string;
  /** Its head lives in a fork, so the worktree was cut from the default branch instead. */
  fork: boolean;
  route: RouteChoice;
  prompt: string;
}

/** The kinds of record a page's Resume can continue. */
export type ResumableFamily = 'attempt' | 'review';

/**
 * One Resume asked for on the page, written before Orca opens its tab in the record's own worktree.
 * It names the Attempt or Review to continue, so the wrapper starts no new record for it.
 */
export interface PendingResume {
  v: number;
  id: string;
  ts: string;
  /** `resume:<worktree path>`; see `pendingResumeKey`. */
  key: string;
  kind: 'resume';
  family: ResumableFamily;
  /** The Attempt's or Review's ID. */
  record: string;
  /** The Route the record has always run. */
  route: RouteChoice;
  /** The message cph sends; empty when the work was already Finished. */
  prompt: string;
}

/** Any record the wrapper may find waiting: an Attempt's launch, a Review's, a Planning, Retro or Walkthrough session's, or a Resume. */
export type PendingRecord = PendingLaunch | PendingReview | PendingSession | PendingRetro | PendingWalkthrough | PendingResume;

export function isBuildRecord(record: PendingRecord): record is PendingLaunch {
  return (BUILD_KINDS as readonly string[]).includes(record.kind);
}

export function isPlanningRecord(record: PendingRecord): record is PendingSession {
  return isPlanningKind(record.kind);
}

export function isRetroRecord(record: PendingRecord): record is PendingRetro {
  return record.kind === 'retro';
}

export function isWalkthroughRecord(record: PendingRecord): record is PendingWalkthrough {
  return record.kind === 'walkthrough';
}

export function isResumeRecord(record: PendingRecord): record is PendingResume {
  return record.kind === 'resume';
}

export function pendingLaunchKey(repo: string, issue: number): string {
  return `${repo}#${issue}`;
}

/**
 * A Review opens in a worktree that already exists, so it is keyed by that worktree's path. An
 * Attempt reusing the same worktree has its own prefix, so the two never collide.
 */
export function pendingReviewKey(worktree: string): string {
  return `review:${worktree}`;
}

/** An Attempt starting in a worktree that already exists; kept apart from a Review of that worktree. */
export function pendingAttemptKey(worktree: string): string {
  return `attempt:${worktree}`;
}

/** A launch keyed by the worktree it opens in: Triage in the main worktree, or a Retro session or Walkthrough in its own. */
export function pendingWorktreeKey(worktree: string): string {
  return `worktree:${worktree}`;
}

/** A Resume opening in its record's worktree; kept apart from anything new starting there. */
export function pendingResumeKey(worktree: string): string {
  return `resume:${worktree}`;
}

/**
 * Whether anything is waiting for its tab in this worktree (a canonical path), so nothing else may
 * launch there: a tab that found two records would consume one and leave the other stranded. A
 * record already stranded is dropped, so it never blocks anything for good.
 */
export function launchIsWaiting(store: EventStore, worktree: string): boolean {
  const keys = [pendingResumeKey, pendingReviewKey, pendingAttemptKey, pendingWorktreeKey].map((keyOf) => keyOf(worktree));
  return keys.some((key) => waitingOrDropped(store, key) !== null);
}

/** The record under `key` while it waits for its tab; a stranded one is deleted and reads as none. */
export function waitingOrDropped(store: EventStore, key: string): PendingRecord | null {
  const record = readPendingLaunch(store, key);
  if (record === null || stillWaiting(record)) return record;
  deletePendingLaunch(store, key);
  return null;
}

/** Writes the record atomically, so a wrapper never reads half a file. */
export function writePendingLaunch<T extends PendingRecord>(
  store: EventStore,
  launch: Omit<T, 'v' | 'id' | 'ts'>,
): T {
  const stored = stampPending<T>(store, launch);
  writeAtomically(pendingLaunchPath(store, launch.key), serialize(stored));
  return stored;
}

/**
 * `writePendingLaunch` for a launch that must not replace a waiting record: null when one is already
 * under the key, so of two processes planning the same launch at once only one goes ahead. A
 * stranded record is dropped first.
 */
export function claimPendingLaunch<T extends PendingRecord>(
  store: EventStore,
  launch: Omit<T, 'v' | 'id' | 'ts'>,
): T | null {
  if (waitingOrDropped(store, launch.key) !== null) return null;
  const stored = stampPending<T>(store, launch);
  return createAtomically(pendingLaunchPath(store, launch.key), serialize(stored)) ? stored : null;
}

/** The record as it is to be written, with the pending folder there to take it. */
function stampPending<T extends PendingRecord>(store: EventStore, launch: Omit<T, 'v' | 'id' | 'ts'>): T {
  mkdirSync(store.paths.pending, { recursive: true, mode: 0o700 });
  return {
    ...launch,
    v: PENDING_LAUNCH_VERSION,
    id: `pln_${randomUUID()}`,
    ts: new Date().toISOString(),
  } as T;
}

function serialize(record: PendingRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

export function readPendingLaunch(store: EventStore, key: string): PendingRecord | null {
  const path = pendingLaunchPath(store, key);
  if (!existsSync(path)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new CphError(`pending launch ${key} is not valid JSON: ${messageOf(error)}`);
  }

  if (!isPendingLaunch(parsed)) {
    throw new CphError(`pending launch ${key} is not a pending-launch record; delete ${path}`);
  }
  return parsed;
}

/** Every key whose record is still waiting, decoded from the pending folder's file names. */
export function pendingKeys(store: EventStore): string[] {
  if (!existsSync(store.paths.pending)) {
    return [];
  }
  return readdirSync(store.paths.pending)
    .filter((name) => name.endsWith('.json'))
    .map((name) => Buffer.from(name.slice(0, -'.json'.length), 'base64url').toString('utf8'));
}

export function deletePendingLaunch(store: EventStore, key: string): void {
  try {
    unlinkSync(pendingLaunchPath(store, key));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw error;
    }
  }
}

/** The key's file name is reversible, so listing the folder shows which launches are waiting. */
function pendingLaunchPath(store: EventStore, key: string): string {
  return join(store.paths.pending, `${Buffer.from(key, 'utf8').toString('base64url')}.json`);
}

function isPendingLaunch(value: unknown): value is PendingRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record['v'] === PENDING_LAUNCH_VERSION &&
    typeof record['key'] === 'string' &&
    typeof record['prompt'] === 'string' &&
    isRouteChoice(record['route']) &&
    (isPlanningKind(record['kind']) ||
      (record['kind'] === 'retro' && typeof record['attempt'] === 'string') ||
      (record['kind'] === 'walkthrough' && typeof record['pr'] === 'number') ||
      (record['kind'] === 'resume' &&
        (record['family'] === 'attempt' || record['family'] === 'review') &&
        typeof record['record'] === 'string') ||
      isRoutedRecord(record))
  );
}

/** An Attempt's or a Review's record, which carries the Router's fields. */
function isRoutedRecord(record: Record<string, unknown>): boolean {
  return (
    (record['kind'] === 'implement' ||
      (record['kind'] === 'review' && typeof record['attempt'] === 'string')) &&
    typeof record['router'] === 'object' &&
    record['router'] !== null &&
    (record['kind'] === 'review' || (typeof record['spec'] === 'object' && record['spec'] !== null))
  );
}

function isRouteChoice(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const route = value as Record<string, unknown>;
  return (
    typeof route['harness'] === 'string' &&
    typeof route['model'] === 'string' &&
    typeof route['effort'] === 'string'
  );
}
