import { finishedWork } from './collector.js';
import { routeChoice, type Config, type RouteChoice } from './config.js';
import { escalationTargets, type EscalationTargets } from './escalate.js';
import type { AttemptKind } from './pending.js';
import { project, reviewBlocker, type ProjectedAttempt } from './projection.js';
import { ResumeStates, type ResumeState } from './resume.js';
import type { EventStore, StoredEvent } from './store.js';

/** An Attempt as the page's in-flight and recent lists, and the board's cards, show it. */
export interface AttemptRow extends ResumeState {
  id: string;
  ticket: string;
  repo: string | null;
  issue: number | null;
  kind: AttemptKind | null;
  /** Null for an Off-Ladder Route. */
  tier: string | null;
  route: RouteChoice;
  startedAt: string;
  worktree: string | null;
  /** When its `attempt.ended` event happened; null while in flight or ended by an annotation alone. */
  endedAt: string | null;
  /** From the projection's open state: an annotation can end an Attempt with no end event. */
  inFlight: boolean;
  endReason: ProjectedAttempt['endReason'];
  /** Whether the Review button is enabled, and why not when it isn't. */
  review: { available: boolean; reason: string | null };
  /** Where an in-flight Attempt can escalate to, or why it can't; null once it has ended. */
  escalation: EscalationTargets | null;
  /** In flight, and its Harness has said its work is complete: read from the transcript, never recorded. */
  finished: boolean;
  /** Ended by closing the tab and still with no end reason, so the mark form should be ready. */
  needsMark: boolean;
  /** The end as recorded, corrections applied, for the mark form to start from. */
  blame: ProjectedAttempt['blame'];
  note: string | null;
}

/** Settled Attempts stay on the recent list this long after they end. */
const RECENT_SETTLED_MS = 7 * 24 * 60 * 60 * 1000;

/** Every open Attempt in the store, oldest first, each saying whether it is Finished. */
export function listInFlight(store: EventStore, config: Config, env: NodeJS.ProcessEnv): AttemptRow[] {
  const events = store.readEvents();
  const projection = project(events);
  const finished = finishedWork(projection, env);
  const resumes = new ResumeStates(projection);
  return projection.attempts.filter((attempt) => attempt.open).map((attempt) => attemptRow(attempt, events, config, resumes, finished));
}

/**
 * Ended Attempts, newest end first: every one that isn't Settled, since it may still need a
 * Review, plus Settled ones from the last week.
 */
export function listRecent(store: EventStore, config: Config, now = Date.now()): AttemptRow[] {
  const events = store.readEvents();
  const endedAt = (attempt: ProjectedAttempt): string => attempt.ended?.ts ?? attempt.started.ts;
  const projection = project(events);
  const resumes = new ResumeStates(projection);
  return projection.attempts
    .filter(
      (attempt) =>
        !attempt.open && (!attempt.settled || now - Date.parse(endedAt(attempt)) <= RECENT_SETTLED_MS),
    )
    .sort((left, right) => endedAt(right).localeCompare(endedAt(left)))
    .map((attempt) => attemptRow(attempt, events, config, resumes));
}

/** `finished` holds the ids of the Finished work, as `finishedWork` reads it: only ever in-flight work. */
export function attemptRow(
  attempt: ProjectedAttempt,
  events: readonly StoredEvent[],
  config: Config,
  resumes: ResumeStates,
  finished: ReadonlySet<string> = new Set(),
): AttemptRow {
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
    inFlight: attempt.open,
    endReason: attempt.endReason,
    review: { available: blocker === null, reason: blocker },
    escalation: attempt.open ? escalationTargets(events, config, attempt.id) : null,
    finished: finished.has(attempt.id),
    needsMark: attempt.closedTab && attempt.unmarked,
    blame: attempt.blame,
    note: attempt.note,
    ...resumes.ofAttempt(attempt),
  };
}
