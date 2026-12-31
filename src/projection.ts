import { endAfter, type AnnotatedEvent, type Blame, type EndReason } from './attempt.js';
import type { ObservedCommits } from './commits.js';
import type { Route } from './config.js';
import { addCost, costOf, emptyCost, resolvedModelOf, type Cost } from './cost.js';
import { ATTEMPT_KINDS, isPlanningKind, type AttemptKind, type BuildKind, type PlanningKind } from './pending.js';
import { fitQuota, readSamples, type QuotaRates } from './quota.js';
import type { EventStore, StoredEvent } from './store.js';
import { plural } from './text.js';
import type { ReviewResult } from './transcripts.js';
import { GRADER_PROMPT_VERSION, verdictOf, type GraderVerdict } from './verdict.js';

export type Grade = 'clean' | 'assisted' | 'failed';

/** More Follow-up turns than this makes a done Attempt assisted. */
export const MAX_CLEAN_FOLLOW_UPS = 2;

/**
 * Collectors older than this version recorded an empty split, marked certain, when they could not
 * list the commits at all, so one of theirs says nothing against an earlier split that held some.
 */
const FIRST_COLLECTOR_TO_TELL_UNLISTED_FROM_NONE = 7;

/** The commit split of a snapshot that was certain of it, and when that snapshot was written. */
export interface CertainSplit {
  ts: string;
  commits: ObservedCommits;
}

/**
 * Pure: turns the append-only event list into Attempts, Tickets, Planning sessions and grader runs. Every
 * derived value is worked out here and never stored, so changing a rule re-judges old Attempts.
 */

export interface ProjectedAttempt {
  id: string;
  ticket: string;
  /** `owner/repo` and issue number of the Ticket, when the start event names them. */
  repo: string | null;
  issue: number | null;
  /** As the launch planner started it. */
  kind: AttemptKind | null;
  /** The worktree path the Attempt runs in. */
  worktree: string | null;
  started: StoredEvent;
  /** The Tier that ran, or null for an Off-Ladder Route. */
  tier: string | null;
  route: Route;
  /** Run by Override on a Route that is not one of the Ladder's Tiers. */
  offLadder: boolean;
  override: boolean;
  /** Started by Escalation from a lower Tier. */
  viaEscalation: boolean;
  /** The first end since it started, or since its last Resume, which reopens it. */
  ended: StoredEvent | null;
  /** Its Resumes, oldest first. */
  resumes: StoredEvent[];
  /** Not ended yet: no `attempt.ended`, and no end reason given later with `cph mark`. */
  open: boolean;
  /** Ended by closing the tab, so the end menu never ran. */
  closedTab: boolean;
  /** Ended with no end reason, even after annotations: it needs `cph mark`. */
  unmarked: boolean;
  /**
   * Grade v1, or null while it can't be judged: not ended, no end reason, or done but never
   * collected.
   */
  grade: Grade | null;
  /** Its outcome can no longer change, so nothing more is collected about it. */
  settled: boolean;
  /** The commit split was matched only by message, so Grade v1 can't be judged from it. */
  commitsUncertain: boolean;
  /** The newest `attempt.observed` snapshot, by its own timestamp. */
  observed: StoredEvent | null;
  /** The newest certain commit split, for when the commits can't be placed again. */
  certainSplit: CertainSplit | null;
  annotations: Omit<AnnotatedEvent, 'type' | 'attempt'>;
  /** Every well-formed Grader verdict, whatever prompt version wrote it. */
  verdicts: GraderVerdict[];
  /**
   * The newest Grader verdict at the current prompt version. An older prompt's verdict is
   * stale: the Attempt counts as ungraded until `cph grade` runs again.
   */
  verdict: GraderVerdict | null;
  /** The grader runs whose verdict on this Attempt I have given a Grade ruling on. */
  ruledRuns: string[];
  /** The first Retro session started for this Attempt, if any. */
  retro: ProjectedRetro | null;
  /** I skipped the retro this Attempt was a candidate for. */
  retroSkipped: boolean;
  /** Mine when I gave one, else the Grader verdict's, marked inferred. */
  effectiveBlame: EffectiveBlame;
  /**
   * Ended, and escalated or abandoned, or done with its PR merged: its outcome is known well
   * enough for the grader to judge.
   */
  gradable: boolean;
  endReason: EndReason | null;
  blame: Blame | null;
  note: string | null;
  /** What the Attempt cost: quota, DeepSeek dollars and notional dollars, priced from its newest snapshot. */
  cost: Cost;
  /** The model ID its transcripts resolved to, by most tokens; null when no tokens were counted. */
  resolvedModel: string | null;
  /** The Review of this Attempt, if one has started. An Attempt has at most one. */
  review: ProjectedReview | null;
  /**
   * Ended as done, not Settled and with no Review yet: it is waiting for its Review. An Attempt in
   * flight can be reviewed too (see `reviewBlocker`) but is not waiting for one.
   */
  reviewable: boolean;
  /** The `worktree.removed` event for this Attempt's worktree, once a merge cleaned it up. */
  worktreeRemoved: StoredEvent | null;
  /** Why the newest cleanup kept this Attempt's worktree; null once removed, or when none kept it. */
  worktreeKept: string | null;
}

/** A Review over one done Attempt's branch, as `review.started` and `review.ended` record it. */
export interface ProjectedReview {
  id: string;
  attempt: string;
  started: StoredEvent;
  /** The first end since it started, or since its last Resume, which reopens it. */
  ended: StoredEvent | null;
  /** Its Resumes, oldest first. */
  resumes: StoredEvent[];
  open: boolean;
  /** The Tier that ran. */
  tier: string | null;
  route: Route;
  override: boolean;
  /** The newest `review.observed` snapshot, by its own timestamp. */
  observed: StoredEvent | null;
  /** The newest certain commit split, for when the commits can't be placed again. */
  certainSplit: CertainSplit | null;
  /** The commit split was matched only by message, so the Review can't be graded from it. */
  commitsUncertain: boolean;
  /**
   * The Review's own Grade, by the rule an Attempt uses. It is never blended into the Attempt's
   * Grade. Null while the Review is open, or when its snapshot is missing or can't be trusted.
   */
  grade: Grade | null;
  /** What the Review's summary line reported, or null when its transcript had none. */
  reviewResult: ReviewResult | null;
  /** What the Review cost, priced from its newest snapshot. */
  cost: Cost;
}

/** A conversation recorded for its usage only: a Planning session, a Retro session or a Walkthrough. */
export interface RecordedSession {
  id: string;
  repo: string | null;
  issue: number | null;
  worktree: string | null;
  started: StoredEvent;
  /** The first end since it started, or since its last Resume, which reopens it. */
  ended: StoredEvent | null;
  /** Its Resumes, oldest first. */
  resumes: StoredEvent[];
  open: boolean;
  route: Route;
  /** The newest `*.observed` snapshot, by its own timestamp. */
  observed: StoredEvent | null;
  /** Ended, and collected since it ended: nothing more is collected about it. */
  settled: boolean;
  /** What the session cost, priced from its newest snapshot. */
  cost: Cost;
}

/**
 * A Planning session, as `session.*` events record it. It is kept apart from Attempts: it is
 * never graded and never counts toward a Tier, but a session keyed to a Ticket is part of that
 * Ticket's Planning cost.
 */
export interface ProjectedSession extends RecordedSession {
  family: 'session';
  kind: PlanningKind | null;
}

/**
 * A Retro session, as `retro.*` events record it. It is not a Planning session, is never graded
 * and is never part of a Ticket cost.
 */
export interface ProjectedRetro extends RecordedSession {
  family: 'retro';
  /** The Retro candidate it reviews. */
  attempt: string;
}

/**
 * A Walkthrough, as `walkthrough.*` events record it: one conversation over an Outside PR. It is
 * not a Review or a Planning session, is never graded and is never part of a Ticket or Map cost.
 */
export interface ProjectedWalkthrough extends RecordedSession {
  family: 'walkthrough';
  /** The Outside PR it reviews, in `repo`; null when its start event named none. */
  pr: number | null;
  /** The PR's head commit when it was launched. */
  head: string | null;
}

export interface EffectiveBlame {
  blame: Blame | null;
  /** Read from the grader because I gave no Blame. */
  inferred: boolean;
}

/** The Attempt a Ticket's cost is compared against, with its own cost. */
export interface WinningAttempt {
  attempt: string;
  cost: Cost;
}

/** What one Ticket took, part by part. The grader's spend is never one of them. */
export interface CostBreakdown {
  /** Every Planning session about the Ticket, whenever it ran. */
  planning: Cost;
  /** Every Attempt on the Ticket, whenever it ran. */
  attempts: Cost;
  /** Every Review of one of those Attempts, whenever it ran. */
  reviews: Cost;
}

/** A breakdown with nothing spent in any part. */
export function emptyBreakdown(): CostBreakdown {
  return { planning: emptyCost(), attempts: emptyCost(), reviews: emptyCost() };
}

/** The sum of a breakdown's three parts. */
export function breakdownTotal(parts: CostBreakdown): Cost {
  return addCost(addCost(parts.planning, parts.attempts), parts.reviews);
}

export interface ProjectedTicket {
  key: string;
  attemptIds: string[];
  /** The sum of its parts. */
  cost: Cost;
  parts: CostBreakdown;
  /**
   * The newest Attempt that ended as done, preferring one whose PR merged, with its own cost;
   * null while none has ended as done. The winner stays Attempt-only.
   */
  winning: WinningAttempt | null;
}

export interface Projection {
  /** In the order the Attempts started. */
  attempts: ProjectedAttempt[];
  tickets: ProjectedTicket[];
  /** In the order the Reviews started. */
  reviews: ProjectedReview[];
  /** Planning sessions, in the order they started. */
  sessions: ProjectedSession[];
  /** Retro sessions, in the order they started. */
  retros: ProjectedRetro[];
  /** Walkthroughs, in the order they started. */
  walkthroughs: ProjectedWalkthrough[];
  /** Every conversation recorded for its usage alone: Planning sessions, then Retro sessions, then Walkthroughs. */
  recordedSessions: AnyRecordedSession[];
  /**
   * Each worktree an Attempt, Review or Planning session recorded against an issue, or a
   * Walkthrough against its Outside PR, by when first recorded.
   */
  worktrees: ProjectedWorktree[];
  graderRuns: ProjectedGraderRun[];
}

/** Any conversation recorded for its usage alone. */
export type AnyRecordedSession = ProjectedSession | ProjectedRetro | ProjectedWalkthrough;

/** Any record a Harness runs for. Only the sessions recorded for their usage say their family. */
export type ProjectedRecord = (ProjectedAttempt & { family?: undefined }) | (ProjectedReview & { family?: undefined }) | AnyRecordedSession;

/** What finished a worktree for its cleanup: a Ticket's PR merging, or one of its issues closing. */
export type CleanupTrigger = 'merged' | 'closed';

/** What finished a Walkthrough's worktree: its Outside PR merging or closing, or a newer Walkthrough of that PR. */
export type WalkthroughCleanupTrigger = CleanupTrigger | 'superseded';

/**
 * A worktree an Attempt, a Review or a Planning session recorded against an issue, whatever the
 * issue's kind, or a Walkthrough against its Outside PR, with what cleanup made of it. A Retro
 * session never makes one. A path Orca reused after a removal is a new worktree: a removal older
 * than the newest recording doesn't count.
 */
export interface ProjectedWorktree {
  repo: string;
  /** As first recorded. */
  path: string;
  /** Every issue recorded against it, in the order first recorded; none for a Walkthrough's. */
  issues: number[];
  /** The Outside PR a Walkthrough recorded it against; null for an issue's worktree. */
  pr: number | null;
  /** The Attempts that ran in it, in the order they started. */
  attempts: ProjectedAttempt[];
  /** When the newest Attempt, Review or Planning session in it started. */
  recordedAt: string;
  /** The `worktree.removed` event since then, if any. */
  removed: StoredEvent | null;
  /** The newest `worktree.kept` event since the last removal of its path; null once removed. */
  kept: StoredEvent | null;
}

/** One `cph grade` run, with what it cost. */
export interface ProjectedGraderRun {
  ts: string;
  cost: Cost;
}

const ANNOTATED_FIELDS = ['endReason', 'blame', 'note'] as const;

/** `rates` turns each notional cost into a Quota estimate; without it quota figures are the measured ones. */
export function project(events: readonly StoredEvent[], rates: QuotaRates | null = null): Projection {
  const attempts = new Map<string, ProjectedAttempt>();
  const tickets = new Map<string, ProjectedTicket>();
  const graderRuns = new Map<string, StoredEvent>();
  const reviews = new Map<string, ProjectedReview>();
  const sessions = new Map<string, ProjectedSession>();
  const retros = new Map<string, ProjectedRetro>();
  const walkthroughs = new Map<string, ProjectedWalkthrough>();

  const worktreeEvents: StoredEvent[] = [];

  for (const event of events) {
    if (event.type === 'worktree.removed' || event.type === 'worktree.kept') {
      // Read for the worktree whatever the Attempt; one with no Attempt was recorded by sessions alone.
      worktreeEvents.push(event);
    }
    if (event.type === 'session.started') {
      const id = String(event['session']);
      const kind = event['kind'];
      sessions.set(id, { ...recordedSession(id, event), family: 'session', kind: isPlanningKind(kind) ? kind : null });
      continue;
    }
    if (event.type === 'session.observed') {
      observeSession(sessions.get(String(event['session'])), event);
      continue;
    }
    if (event.type === 'session.resumed') {
      reopen(sessions.get(String(event['session'])), event);
      continue;
    }
    if (event.type === 'retro.resumed') {
      reopen(retros.get(String(event['retro'])), event);
      continue;
    }
    if (event.type === 'walkthrough.resumed') {
      reopen(walkthroughs.get(String(event['walkthrough'])), event);
      continue;
    }
    if (event.type === 'review.resumed') {
      reopen(reviews.get(String(event['review'])), event);
      continue;
    }
    if (event.type === 'session.ended') {
      endSession(sessions.get(String(event['session'])), event);
      continue;
    }
    if (event.type === 'retro.started') {
      const id = String(event['retro']);
      retros.set(id, { ...recordedSession(id, event), family: 'retro', attempt: String(event['attempt']) });
      continue;
    }
    if (event.type === 'retro.observed') {
      observeSession(retros.get(String(event['retro'])), event);
      continue;
    }
    if (event.type === 'retro.ended') {
      endSession(retros.get(String(event['retro'])), event);
      continue;
    }
    if (event.type === 'walkthrough.started') {
      const id = String(event['walkthrough']);
      const pr = typeof event['pr'] === 'number' ? event['pr'] : null;
      const head = typeof event['head'] === 'string' ? event['head'] : null;
      walkthroughs.set(id, { ...recordedSession(id, event), family: 'walkthrough', pr, head });
      continue;
    }
    if (event.type === 'walkthrough.observed') {
      observeSession(walkthroughs.get(String(event['walkthrough'])), event);
      continue;
    }
    if (event.type === 'walkthrough.ended') {
      endSession(walkthroughs.get(String(event['walkthrough'])), event);
      continue;
    }
    if (event.type === 'review.started') {
      const id = String(event['review']);
      reviews.set(id, {
        id,
        attempt: String(event['attempt']),
        started: event,
        ended: null,
        resumes: [],
        open: true,
        tier: typeof event['tier'] === 'string' ? event['tier'] : null,
        route: event['route'] as Route,
        override: event['override'] === true,
        observed: null,
        certainSplit: null,
        commitsUncertain: false,
        grade: null,
        reviewResult: null,
        cost: emptyCost(),
      });
      continue;
    }
    if (event.type === 'review.observed') {
      const review = reviews.get(String(event['review']));
      if (review !== undefined) {
        if (review.observed === null || event.ts >= review.observed.ts) {
          review.observed = event;
        }
        keepCertainSplit(review, event);
      }
      continue;
    }
    if (event.type === 'review.ended') {
      const review = reviews.get(String(event['review']));
      if (review !== undefined) {
        review.ended = endAfter(review.ended, event);
        review.open = false;
      }
      continue;
    }
    if (event.type === 'grader.run') {
      graderRuns.set(String(event['run']), event);
      continue;
    }
    if (event.type === 'attempt.started') {
      const id = String(event['attempt']);
      const key = ticketKey(event['ticket']);
      const tags = Array.isArray(event['tags']) ? (event['tags'] as unknown[]) : [];
      const tier = typeof event['tier'] === 'string' ? event['tier'] : null;
      const ticketFields = (event['ticket'] ?? {}) as { repo?: unknown; issue?: unknown };
      const kind = event['kind'];
      attempts.set(id, {
        id,
        ticket: key,
        repo: typeof ticketFields.repo === 'string' ? ticketFields.repo : null,
        issue: typeof ticketFields.issue === 'number' ? ticketFields.issue : null,
        kind: (ATTEMPT_KINDS as readonly unknown[]).includes(kind) ? (kind as AttemptKind) : null,
        worktree: typeof event['worktree'] === 'string' ? event['worktree'] : null,
        started: event,
        tier,
        route: event['route'] as Route,
        offLadder: tier === null || tags.includes('off-ladder'),
        override: tags.includes('override'),
        viaEscalation: event['escalation'] != null,
        ended: null,
        resumes: [],
        open: true,
        closedTab: false,
        unmarked: false,
        grade: null,
        settled: false,
        commitsUncertain: false,
        observed: null,
        certainSplit: null,
        annotations: {},
        verdicts: [],
        verdict: null,
        ruledRuns: [],
        retro: null,
        retroSkipped: false,
        effectiveBlame: { blame: null, inferred: false },
        gradable: false,
        endReason: null,
        blame: null,
        note: null,
        cost: emptyCost(),
        resolvedModel: null,
        review: null,
        reviewable: false,
        worktreeRemoved: null,
        worktreeKept: null,
      });
      let ticket = tickets.get(key);
      if (ticket === undefined) {
        ticket = {
          key,
          attemptIds: [],
          cost: emptyCost(),
          parts: emptyBreakdown(),
          winning: null,
        };
        tickets.set(key, ticket);
      }
      ticket.attemptIds.push(id);
      continue;
    }

    // Events for an Attempt the log never started are ignored rather than fatal.
    const attempt = attempts.get(String(event['attempt']));
    if (attempt === undefined) {
      continue;
    }
    switch (event.type) {
      case 'attempt.ended':
        attempt.ended = endAfter(attempt.ended, event);
        break;
      case 'attempt.resumed':
        reopen(attempt, event);
        break;
      case 'attempt.observed':
        if (attempt.observed === null || event.ts >= attempt.observed.ts) {
          attempt.observed = event;
        }
        keepCertainSplit(attempt, event);
        break;
      case 'attempt.annotated':
        for (const field of ANNOTATED_FIELDS) {
          if (field in event) {
            (attempt.annotations as Record<string, unknown>)[field] = event[field];
          }
        }
        break;
      case 'grade.ruled':
        attempt.ruledRuns.push(String(event['run']));
        break;
      case 'retro.skipped':
        attempt.retroSkipped = true;
        break;
      case 'worktree.removed':
        attempt.worktreeRemoved ??= event;
        break;
      case 'worktree.kept':
        attempt.worktreeKept = typeof event['reason'] === 'string' ? event['reason'] : null;
        break;
      case 'grader.verdict': {
        const verdict = verdictOf(event);
        if (verdict === null) break;
        attempt.verdicts.push(verdict);
        if (verdict.promptVersion === GRADER_PROMPT_VERSION && (attempt.verdict === null || verdict.ts >= attempt.verdict.ts)) {
          attempt.verdict = verdict;
        }
        break;
      }
    }
  }

  for (const attempt of attempts.values()) {
    const { annotations } = attempt;
    const end: Record<string, unknown> = attempt.ended ?? {};
    attempt.endReason = annotations.endReason ?? (end['reason'] as EndReason | null | undefined) ?? null;
    attempt.blame = annotations.blame ?? (end['blame'] as Blame | null | undefined) ?? null;
    attempt.note = annotations.note ?? null;
    attempt.open = attempt.ended === null && attempt.endReason === null;
    attempt.closedTab = attempt.ended?.['via'] === 'sighup';
    attempt.unmarked = !attempt.open && attempt.endReason === null;
    attempt.settled = !attempt.open && isSettled(attempt);
    attempt.commitsUncertain = commitSplitUncertain(attempt.observed);
    attempt.grade = attempt.open ? null : gradeV1(attempt);
    attempt.effectiveBlame = effectiveBlame(attempt);
    attempt.cost = costOf(attempt.observed, rates);
    attempt.resolvedModel = resolvedModelOf(attempt.observed);
    if (attempt.worktreeRemoved !== null) attempt.worktreeKept = null;
    attempt.gradable = !attempt.open && (endedInFailure(attempt) || (attempt.endReason === 'done' && prState(attempt) === 'merged'));
  }

  for (const session of [...sessions.values(), ...retros.values(), ...walkthroughs.values()]) {
    const { ended, observed } = session;
    session.settled = ended !== null && observed !== null && observed.ts >= ended.ts;
    session.cost = costOf(session.observed, rates);
  }

  for (const retro of retros.values()) {
    const attempt = attempts.get(retro.attempt);
    if (attempt !== undefined) {
      attempt.retro ??= retro;
    }
  }

  for (const session of sessions.values()) {
    // A wayfinder session is never Ticket cost, even when its issue later gets Attempts.
    if (session.kind === 'wayfinder' || session.repo === null || session.issue === null) continue;
    const key = `${session.repo}#${session.issue}`;
    const ticket = tickets.get(key);
    if (ticket !== undefined) {
      ticket.parts.planning = addCost(ticket.parts.planning, session.cost);
    }
  }

  for (const review of reviews.values()) {
    review.commitsUncertain = commitSplitUncertain(review.observed);
    review.grade = review.open ? null : gradeEvidence(review.observed, review.commitsUncertain);
    review.reviewResult = reviewResultOf(review.observed);
    review.cost = costOf(review.observed, rates);
  }

  // The first Review started for an Attempt is its Review; there is never meant to be a second.
  for (const review of reviews.values()) {
    const attempt = attempts.get(review.attempt);
    if (attempt !== undefined) {
      attempt.review ??= review;
    }
  }
  for (const attempt of attempts.values()) {
    attempt.reviewable = !attempt.open && reviewBlocker(attempt) === null;
  }

  for (const ticket of tickets.values()) {
    let newestDone: ProjectedAttempt | null = null;
    let newestMerged: ProjectedAttempt | null = null;
    for (const id of ticket.attemptIds) {
      const attempt = attempts.get(id)!;
      ticket.parts.attempts = addCost(ticket.parts.attempts, attempt.cost);
      if (attempt.review !== null) {
        ticket.parts.reviews = addCost(ticket.parts.reviews, attempt.review.cost);
      }
      if (attempt.endReason !== 'done') continue;
      newestDone = attempt;
      if (prState(attempt) === 'merged') {
        newestMerged = attempt;
      }
    }
    ticket.cost = breakdownTotal(ticket.parts);
    const winner = newestMerged ?? newestDone;
    if (winner !== null) {
      ticket.winning = { attempt: winner.id, cost: winner.cost };
    }
  }

  const recordedSessions: AnyRecordedSession[] = [...sessions.values(), ...retros.values(), ...walkthroughs.values()];
  const worktrees = projectWorktrees(
    [...attempts.values()],
    [...reviews.values()],
    [...sessions.values()],
    [...walkthroughs.values()],
    worktreeEvents,
  );
  return {
    attempts: [...attempts.values()],
    tickets: [...tickets.values()],
    reviews: [...reviews.values()],
    sessions: [...sessions.values()],
    retros: [...retros.values()],
    walkthroughs: [...walkthroughs.values()],
    recordedSessions,
    worktrees,
    graderRuns: [...graderRuns.values()].map((run) => ({ ts: run.ts, cost: costOf(run, rates) })),
  };
}

/** Projects already-read events with the Quota rates the store's samples fit. */
export function projectWithQuota(events: readonly StoredEvent[], store: EventStore): Projection {
  return project(events, fitQuota(readSamples(store)));
}

/** Each recorded worktree, with the cleanup events about its path since it was last recorded. */
function projectWorktrees(
  attempts: readonly ProjectedAttempt[],
  reviews: readonly ProjectedReview[],
  sessions: readonly ProjectedSession[],
  walkthroughs: readonly ProjectedWalkthrough[],
  events: readonly StoredEvent[],
): ProjectedWorktree[] {
  const byPath = new Map<string, ProjectedWorktree>();
  const recordAt = (repo: string, path: string, started: StoredEvent): ProjectedWorktree => {
    const key = `${repo}\u0000${path}`;
    let worktree = byPath.get(key);
    if (worktree === undefined) {
      worktree = { repo, path, issues: [], pr: null, attempts: [], recordedAt: started.ts, removed: null, kept: null };
      byPath.set(key, worktree);
    }
    if (started.ts > worktree.recordedAt) worktree.recordedAt = started.ts;
    return worktree;
  };
  const recordIn = (repo: string | null, issue: number | null, path: string | null, started: StoredEvent): ProjectedWorktree | null => {
    if (repo === null || issue === null || path === null) return null;
    const worktree = recordAt(repo, path, started);
    if (!worktree.issues.includes(issue)) worktree.issues.push(issue);
    return worktree;
  };
  const byId = new Map(attempts.map((attempt) => [attempt.id, attempt]));
  for (const attempt of [...attempts].sort((left, right) => left.started.ts.localeCompare(right.started.ts))) {
    recordIn(attempt.repo, attempt.issue, attempt.worktree, attempt.started)?.attempts.push(attempt);
  }
  for (const review of reviews) {
    const attempt = byId.get(review.attempt);
    const path = review.started['worktree'];
    recordIn(attempt?.repo ?? null, attempt?.issue ?? null, typeof path === 'string' ? path : null, review.started);
  }
  for (const session of sessions) {
    recordIn(session.repo, session.issue, session.worktree, session.started);
  }
  for (const walkthrough of walkthroughs) {
    if (walkthrough.repo !== null && walkthrough.worktree !== null && walkthrough.pr !== null) {
      recordAt(walkthrough.repo, walkthrough.worktree, walkthrough.started).pr = walkthrough.pr;
    }
  }
  for (const event of events) {
    const worktree = byPath.get(`${String(event['repo'])}\u0000${String(event['path'])}`);
    if (worktree === undefined) continue;
    if (event.type === 'worktree.removed') {
      // Any removal ends what was kept; one older than the newest recording was of an earlier worktree.
      worktree.kept = null;
      if (event.ts >= worktree.recordedAt) worktree.removed ??= event;
    } else if (worktree.removed === null) {
      worktree.kept = event;
    }
  }
  return [...byPath.values()];
}

/** What a `session.started`, `retro.started` or `walkthrough.started` event says of the conversation it opens. */
function recordedSession(id: string, event: StoredEvent): RecordedSession {
  const project = (event['project'] ?? {}) as { repo?: unknown };
  return {
    id,
    repo: typeof project.repo === 'string' ? project.repo : null,
    issue: typeof event['issue'] === 'number' ? event['issue'] : null,
    worktree: typeof event['worktree'] === 'string' ? event['worktree'] : null,
    started: event,
    ended: null,
    resumes: [],
    open: true,
    route: event['route'] as Route,
    observed: null,
    settled: false,
    cost: emptyCost(),
  };
}

/** Keeps the newest certain commit split, which may not be the newest snapshot's. */
function keepCertainSplit(of: { certainSplit: CertainSplit | null }, event: StoredEvent): void {
  const recorded = event['commits'] as { harness?: unknown; hand?: unknown } | undefined;
  if (!Array.isArray(recorded?.harness) || !Array.isArray(recorded.hand) || commitSplitUncertain(event)) return;
  const kept = of.certainSplit;
  if (kept !== null && event.ts < kept.ts) return;
  const commits: ObservedCommits = { harness: recorded.harness, hand: recorded.hand, uncertain: false };
  const version = (event['collector'] as { version?: unknown } | undefined)?.version;
  const mayBeUnlisted = typeof version === 'number' && version < FIRST_COLLECTOR_TO_TELL_UNLISTED_FROM_NONE;
  if (mayBeUnlisted && !holdsCommits(commits) && kept !== null && holdsCommits(kept.commits)) return;
  of.certainSplit = { ts: event.ts, commits };
}

function holdsCommits(commits: ObservedCommits): boolean {
  return commits.harness.length > 0 || commits.hand.length > 0;
}

function observeSession(session: RecordedSession | undefined, event: StoredEvent): void {
  if (session !== undefined && (session.observed === null || event.ts >= session.observed.ts)) {
    session.observed = event;
  }
}

function endSession(session: RecordedSession | undefined, event: StoredEvent): void {
  if (session !== undefined) {
    session.ended = endAfter(session.ended, event);
    session.open = false;
  }
}

/** A Resume puts its record back in flight, so the next end is the one that counts. */
function reopen(record: { ended: StoredEvent | null; open: boolean; resumes: StoredEvent[] } | undefined, event: StoredEvent): void {
  if (record !== undefined) {
    record.ended = endAfter(record.ended, event);
    record.open = true;
    record.resumes.push(event);
  }
}

/**
 * The Tier a Ticket's next launch of this kind starts on when the latest such Attempt was
 * abandoned with Blame = spec: the spec gets fixed, so the same Tier is tried again. Null when
 * there is nothing to carry.
 */
export function carriedTierName(
  projection: Projection,
  launch: { kind: BuildKind; repo: string; issue: number },
): string | null {
  const last = projection.attempts
    .filter((attempt) => attempt.repo === launch.repo && attempt.issue === launch.issue && attempt.kind === launch.kind)
    .at(-1);
  if (last === undefined || last.endReason !== 'abandoned' || last.blame !== 'spec') {
    return null;
  }
  return last.tier;
}

/**
 * Why a Review can't start on this Attempt, or null when it can. An Attempt still in flight can
 * be reviewed, since launching the Review ends it as done first, unless its PR is already merged
 * or closed: that would make it Settled the moment it ended.
 */
export function reviewBlocker(attempt: ProjectedAttempt): string | null {
  if (attempt.review !== null) {
    return 'the Attempt already has a Review';
  }
  if (!attempt.open) {
    if (attempt.endReason === null) {
      return 'the Attempt ended with no end reason; mark it done first';
    }
    if (attempt.endReason !== 'done') {
      return `the Attempt was ${attempt.endReason}`;
    }
  }
  const pr = prState(attempt);
  if (pr === 'merged' || pr === 'closed') {
    return `the Attempt's PR is ${pr}`;
  }
  return null;
}

function effectiveBlame(attempt: ProjectedAttempt): EffectiveBlame {
  if (attempt.blame !== null) {
    return { blame: attempt.blame, inferred: false };
  }
  // The grader's `none` says nobody is to blame, which is no Blame at all.
  const graded = attempt.verdict?.blame;
  return graded === undefined || graded === 'none' ? { blame: null, inferred: false } : { blame: graded, inferred: true };
}

/** The name an Attempt's results go under: its Tier, or its Route when it ran Off-Ladder. */
export function rowName(attempt: ProjectedAttempt): string {
  return attempt.tier === null || attempt.offLadder ? routeName(attempt.route) : attempt.tier;
}

export function routeName({ harness, model, effort }: Route): string {
  return `${harness} ${model} ${effort}`;
}

/** A Grader disagreement still waiting for my Grade ruling, with both sides of it. */
export interface OpenDisagreement {
  /** The grader run whose verdict disagrees, which a ruling names. */
  run: string;
  /** The grader prompt version that verdict was given at. */
  promptVersion: number;
  /** Grade v1, and the signals it was worked out from. */
  grade: Grade;
  gradeReason: string;
  graderGrade: Grade;
  graderReason: string;
}

/**
 * The Attempt's Grade v1 against its current Grader verdict, when it has both, they differ and I
 * haven't ruled on that verdict.
 */
export function openDisagreement(attempt: ProjectedAttempt): OpenDisagreement | null {
  const { grade, verdict } = attempt;
  if (grade === null || verdict === null || verdict.grade === grade || attempt.ruledRuns.includes(verdict.run)) {
    return null;
  }
  return {
    run: verdict.run,
    promptVersion: verdict.promptVersion,
    grade,
    gradeReason: gradeReason(attempt),
    graderGrade: verdict.grade,
    graderReason: verdict.reason,
  };
}

/** What a Grade v1 was computed from, in words; only meaningful for an Attempt that has one. */
function gradeReason(attempt: ProjectedAttempt): string {
  if (endedInFailure(attempt)) {
    return String(attempt.endReason);
  }
  const { hand, followUps } = gradeSignals(attempt.observed);
  const limit = followUps > MAX_CLEAN_FOLLOW_UPS ? ` (clean allows ${MAX_CLEAN_FOLLOW_UPS})` : '';
  return `${hand === 0 ? 'no hand commits' : plural(hand, 'hand commit')}, ${plural(followUps, 'follow-up turn')}${limit}`;
}

/** A Retro candidate still waiting for a Retro session or a Skip, with why it is one. */
export interface OpenRetroCandidate {
  /** The Blame is the grader's, because I gave none. */
  inferred: boolean;
  graderReason: string | null;
}

/**
 * Environment Blame, mine or inferred, makes an Attempt worth a retro. It stays one until a Retro
 * session starts for it or I skip it.
 */
export function openRetroCandidate(attempt: ProjectedAttempt): OpenRetroCandidate | null {
  if (attempt.effectiveBlame.blame !== 'environment' || attempt.retro !== null || attempt.retroSkipped) {
    return null;
  }
  return { inferred: attempt.effectiveBlame.inferred, graderReason: attempt.verdict?.reason ?? null };
}

/** Gradable, and with no verdict at the current prompt version. */
export function needsGrading(attempt: ProjectedAttempt): boolean {
  return attempt.gradable && attempt.verdict === null;
}

export interface SnapshotTranscript {
  path: string;
  sha256: string;
  subagent: boolean;
}

/** Needing a grade, with a transcript to give one from: what `cph grade` would grade. */
export function awaitsGrading(attempt: ProjectedAttempt): boolean {
  return needsGrading(attempt) && transcriptsOf(attempt).length > 0;
}

/** The transcripts the last snapshot of an Attempt or a Review lists. */
export function transcriptsOf(subject: { observed: StoredEvent | null }): SnapshotTranscript[] {
  const transcripts = subject.observed?.['transcripts'];
  if (!Array.isArray(transcripts)) return [];
  return transcripts.flatMap((entry) => {
    const { path, sha256, subagent } = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    return typeof path === 'string' && typeof sha256 === 'string' ? [{ path, sha256, subagent: subagent === true }] : [];
  });
}

function gradeV1(attempt: ProjectedAttempt): Grade | null {
  if (endedInFailure(attempt)) {
    return 'failed';
  }
  return attempt.endReason === 'done' ? gradeEvidence(attempt.observed, attempt.commitsUncertain) : null;
}

/** The part of Grade v1 an Attempt and a Review share: how much of the human the snapshot shows. */
function gradeEvidence(observed: StoredEvent | null, commitsUncertain: boolean): Grade | null {
  if (observed === null) {
    return null;
  }
  // A snapshot that found no transcript is no evidence of a clean Attempt.
  const transcripts = observed['transcripts'];
  if (Array.isArray(transcripts) && transcripts.length === 0) {
    return null;
  }
  // Guessing which commits are the Harness's would make the Grade itself a guess.
  if (commitsUncertain) {
    return null;
  }
  const { hand, followUps } = gradeSignals(observed);
  return hand > 0 || followUps > MAX_CLEAN_FOLLOW_UPS ? 'assisted' : 'clean';
}

/** What Grade v1 weighs in a snapshot: its Hand commits and Follow-up turns. */
function gradeSignals(observed: StoredEvent | null): { hand: number; followUps: number } {
  const followUps = observed?.['followUpTurns'];
  return {
    hand: observed === null ? 0 : handCommitCount(observed),
    followUps: typeof followUps === 'number' ? followUps : 0,
  };
}

function reviewResultOf(observed: StoredEvent | null): ReviewResult | null {
  const result = observed?.['reviewResult'];
  if (typeof result !== 'object' || result === null) {
    return null;
  }
  const { fixed, judgementCalls, applied, defects } = result as Partial<Record<keyof ReviewResult, unknown>>;
  return Number.isInteger(fixed) && Number.isInteger(judgementCalls)
    ? {
        fixed: fixed as number,
        judgementCalls: judgementCalls as number,
        applied: Number.isInteger(applied) ? (applied as number) : null,
        defects: Number.isInteger(defects) ? (defects as number) : null,
      }
    : null;
}

function commitSplitUncertain(observed: StoredEvent | null): boolean {
  const commits = observed?.['commits'];
  return typeof commits === 'object' && commits !== null && (commits as { uncertain?: unknown }).uncertain === true;
}

export function handCommitCount(observed: StoredEvent): number {
  const commits = observed['commits'];
  if (typeof commits !== 'object' || commits === null) {
    return 0;
  }
  const hand = (commits as { hand?: unknown }).hand;
  return Array.isArray(hand) ? hand.length : 0;
}

/** Escalated or abandoned, or done with its PR merged or closed in the newest snapshot. */
function isSettled(attempt: ProjectedAttempt): boolean {
  if (endedInFailure(attempt)) {
    return true;
  }
  const state = prState(attempt);
  return attempt.endReason === 'done' && (state === 'merged' || state === 'closed');
}

export function prState(attempt: ProjectedAttempt): string | null {
  const pr = attempt.observed?.['pr'];
  const state = typeof pr === 'object' && pr !== null ? (pr as { state?: unknown }).state : null;
  return typeof state === 'string' ? state : null;
}

function endedInFailure(attempt: ProjectedAttempt): boolean {
  return attempt.endReason === 'escalated' || attempt.endReason === 'abandoned';
}

function ticketKey(ticket: unknown): string {
  if (typeof ticket === 'object' && ticket !== null) {
    const { key, repo, issue } = ticket as { key?: unknown; repo?: unknown; issue?: unknown };
    if (typeof key === 'string') {
      return key;
    }
    return `${String(repo)}#${String(issue)}`;
  }
  return 'unknown';
}
