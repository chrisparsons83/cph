import { routeChoice, type RouteChoice } from './config.js';
import type { BuildKind } from './pending.js';
import { project, reviewBlocker, type ProjectedAttempt } from './projection.js';
import type { EventStore } from './store.js';

/** An Attempt as the page's in-flight and recent lists show it. */
export interface AttemptRow {
  id: string;
  ticket: string;
  repo: string | null;
  issue: number | null;
  kind: BuildKind | null;
  /** Null for an Off-Ladder Route. */
  tier: string | null;
  route: RouteChoice;
  startedAt: string;
  worktree: string | null;
  /** When it ended, or null while in flight. */
  endedAt: string | null;
  endReason: ProjectedAttempt['endReason'];
  /** Whether the Review button is enabled, and why not when it isn't. */
  review: { available: boolean; reason: string | null };
}

/** Settled Attempts stay on the recent list this long after they end. */
const RECENT_SETTLED_MS = 7 * 24 * 60 * 60 * 1000;

/** Every open Attempt in the store, oldest first. */
export function listInFlight(store: EventStore): AttemptRow[] {
  return project(store.readEvents())
    .attempts.filter((attempt) => attempt.open)
    .map(attemptRow);
}

/**
 * Ended Attempts, newest end first: every one that isn't Settled, since it may still need a
 * Review, plus Settled ones from the last week.
 */
export function listRecent(store: EventStore, now = Date.now()): AttemptRow[] {
  const endedAt = (attempt: ProjectedAttempt): string => attempt.ended?.ts ?? attempt.started.ts;
  return project(store.readEvents())
    .attempts.filter(
      (attempt) =>
        !attempt.open && (!attempt.settled || now - Date.parse(endedAt(attempt)) <= RECENT_SETTLED_MS),
    )
    .sort((left, right) => endedAt(right).localeCompare(endedAt(left)))
    .map(attemptRow);
}

function attemptRow(attempt: ProjectedAttempt): AttemptRow {
  const blocker = reviewBlocker(attempt);
  return {
    id: attempt.id,
    ticket: attempt.ticket,
    repo: attempt.repo,
    issue: attempt.issue,
    kind: attempt.kind,
    tier: attempt.tier,
    route: routeChoice(attempt.route),
    startedAt: attempt.started.ts,
    worktree: attempt.worktree,
    endedAt: attempt.ended?.ts ?? null,
    endReason: attempt.endReason,
    review: { available: blocker === null, reason: blocker },
  };
}
