import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import type { RouteChoice } from './config.js';
import { CphError, messageOf } from './errors.js';
import type { ScoreSource, Size } from './router.js';
import type { EventStore } from './store.js';

/** Version of the pending-launch file schema, independent of the Ladder config version. */
export const PENDING_LAUNCH_VERSION = 1;

export type BuildKind = 'implement' | 'diagnose';

export const BUILD_KINDS: readonly BuildKind[] = ['implement', 'diagnose'];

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
 * One planned launch, written before Orca creates the worktree. The wrapper treats its
 * presence as the only reason to route a launch.
 */
export interface PendingLaunch {
  v: number;
  id: string;
  ts: string;
  /** `owner/repo#N`, or `worktree:<path>` for a launch that has no issue. */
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

/** Any record the wrapper may find waiting: an Attempt's launch or a Review's. */
export type PendingRecord = PendingLaunch | PendingReview;

export function pendingLaunchKey(repo: string, issue: number): string {
  return `${repo}#${issue}`;
}

/**
 * A Review opens in a worktree that already exists, so it is keyed by that worktree's path. A
 * new Attempt for the same Ticket gets its own worktree, so the two never collide.
 */
export function pendingReviewKey(worktree: string): string {
  return `review:${worktree}`;
}

/** Writes the record atomically, so a wrapper never reads half a file. */
export function writePendingLaunch<T extends PendingRecord>(
  store: EventStore,
  launch: Omit<T, 'v' | 'id' | 'ts'>,
): T {
  const stored = {
    ...launch,
    v: PENDING_LAUNCH_VERSION,
    id: `pln_${randomUUID()}`,
    ts: new Date().toISOString(),
  } as T;

  mkdirSync(store.paths.pending, { recursive: true, mode: 0o700 });
  const target = pendingLaunchPath(store, launch.key);
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(temporary, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, target);
  return stored;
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
    (record['kind'] === 'implement' ||
      record['kind'] === 'diagnose' ||
      (record['kind'] === 'review' && typeof record['attempt'] === 'string')) &&
    isRouteChoice(record['route']) &&
    typeof record['router'] === 'object' &&
    record['router'] !== null &&
    (record['kind'] === 'review' || (typeof record['spec'] === 'object' && record['spec'] !== null)) &&
    typeof record['prompt'] === 'string'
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
