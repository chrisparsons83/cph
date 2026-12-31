import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

import { CphError } from './errors.js';
import type { EventStore, StoredEvent } from './store.js';

export type EndReason = 'done' | 'escalated' | 'abandoned';
export type Blame = 'route' | 'spec' | 'environment';
/** How an Attempt ended. `review` is a Review launched on it while it was still in flight, which ends it as done. */
export type EndVia = 'menu' | 'cph done' | 'cph escalate' | 'cph abandon' | 'page' | 'sighup' | 'review';

export const BLAMES: readonly Blame[] = ['route', 'spec', 'environment'];
export const END_REASONS: readonly EndReason[] = ['done', 'escalated', 'abandoned'];

export interface EndAnswers {
  reason: EndReason | null;
  blame: Blame | null;
}

/** Every optional question skipped and no reason given, as a closed tab records it. */
export const NO_ANSWERS: EndAnswers = { reason: null, blame: null };

export interface EndedEvent extends EndAnswers {
  type: 'attempt.ended';
  attempt: string;
  via: EndVia;
}

/** A correction to an Attempt's end. Only the fields given are present; the last value wins per field. */
export interface AnnotatedEvent {
  type: 'attempt.annotated';
  attempt: string;
  endReason?: EndReason;
  blame?: Blame;
  note?: string;
}

/** Appends `attempt.ended`. Nothing is written if the Attempt has already ended. */
export function recordEnd(store: EventStore, attempt: string, via: EndVia, answers: EndAnswers): void {
  if (findEnd(store.readEvents(), attempt) !== null) {
    return;
  }
  const event: EndedEvent = { type: 'attempt.ended', attempt, via, ...answers };
  store.append(event);
}

/**
 * Ends an Attempt still in flight as done because a Review was launched on it. The launch planner
 * calls it, and so does the Review's wrapper, whose tab can start before the planner gets there.
 */
export function endForReview(store: EventStore, attempt: string): void {
  recordEnd(store, attempt, 'review', { reason: 'done', blame: null });
}

/**
 * Appends an `attempt.annotated` correction (`cph mark` and the page's mark form). Refuses one
 * with no fields, or for an Attempt the log never started; earlier lines are never touched.
 */
export function recordAnnotation(store: EventStore, event: AnnotatedEvent): void {
  if (Object.keys(event).length === 2) {
    throw new CphError('nothing to record; give an end reason, Blame or a note');
  }
  if (findStarted(store.readEvents(), event.attempt) === null) {
    throw new CphError(`no Attempt ${event.attempt} in the event log`);
  }
  store.append(event);
}

/** A blank note is no note at all. */
export function normalizeNote(note: string | null | undefined): string | null {
  const trimmed = note?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

export function findStarted(events: readonly StoredEvent[], attempt: string): StoredEvent | null {
  return events.find((event) => event.type === 'attempt.started' && event['attempt'] === attempt) ?? null;
}

/**
 * The end that counts for any kind of record once `event`, one of its ends or Resumes, is read: the
 * first since it started, or since its last Resume, which reopens it.
 */
export function endAfter(ended: StoredEvent | null, event: StoredEvent): StoredEvent | null {
  return event.type.endsWith('.resumed') ? null : (ended ?? event);
}

/** The end that counts for the Attempt; null while it is still to end. */
export function findEnd(events: readonly StoredEvent[], attempt: string): StoredEvent | null {
  return events
    .filter((event) => event['attempt'] === attempt && (event.type === 'attempt.ended' || event.type === 'attempt.resumed'))
    .reduce<StoredEvent | null>(endAfter, null);
}

/**
 * The newest Attempt started in this worktree (or a directory inside it, where the Harness
 * was launched from a subdirectory), whether or not it has ended.
 */
export function latestAttemptIn(events: readonly StoredEvent[], worktree: string): string | null {
  const target = canonical(worktree);
  const inside = (path: string): boolean => path === target || path.startsWith(`${target}${sep}`);
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (
      event?.type === 'attempt.started' &&
      typeof event['worktree'] === 'string' &&
      typeof event['attempt'] === 'string' &&
      inside(canonical(event['worktree']))
    ) {
      return event['attempt'];
    }
  }
  return null;
}

/** The real path, so a symlinked and a plain spelling of one worktree compare equal. */
export function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
