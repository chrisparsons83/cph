import { routeChoice, type RouteChoice } from './config.js';
import type { BuildKind } from './pending.js';
import { project } from './projection.js';
import type { EventStore } from './store.js';

/** An Attempt that hasn't ended, as the page's in-flight list shows it. */
export interface InFlightAttempt {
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
}

/** Every open Attempt in the store, oldest first. */
export function listInFlight(store: EventStore): InFlightAttempt[] {
  return project(store.readEvents())
    .attempts.filter((attempt) => attempt.open)
    .map((attempt) => ({
      id: attempt.id,
      ticket: attempt.ticket,
      repo: attempt.repo,
      issue: attempt.issue,
      kind: attempt.kind,
      tier: attempt.tier,
      route: routeChoice(attempt.route),
      startedAt: attempt.started.ts,
      worktree: attempt.worktree,
    }));
}
