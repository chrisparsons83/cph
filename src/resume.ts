import { existsSync } from 'node:fs';

import { canonical } from './attempt.js';
import { attemptFinished, conversationsOf, laterStartsOnPath, pinnedSessionId, resumedConversations, reviewFinished } from './collector.js';
import { routeChoice, type Route } from './config.js';
import { CphError } from './errors.js';
import { runCommand } from './exec.js';
import { record as fieldsOf } from './json.js';
import { agentLaunchArgs } from './launch.js';
import { orcaCommand } from './orca.js';
import {
  deletePendingLaunch,
  pendingAttemptKey,
  pendingResumeKey,
  pendingReviewKey,
  pendingWorktreeKey,
  waitingOrDropped,
  writePendingLaunch,
  type PendingResume,
  type ResumableFamily,
} from './pending.js';
import { ownProcess, RunningHarnesses, type ProcessDetails } from './processes.js';
import {
  prState,
  project,
  type ProjectedAttempt,
  type ProjectedReview,
  type Projection,
  type AnyRecordedSession,
} from './projection.js';
import { EventStore, type StoredEvent } from './store.js';
import { RESUME_MESSAGE, withSuccessors, type SavedConversation } from './transcripts.js';

/** A Resume asked for on work that doesn't exist or can't be resumed now. */
export class NotResumable extends CphError {}

/** Every kind of record a Harness runs for, by the name its events go under. */
export type RecordFamily = 'attempt' | 'review' | AnyRecordedSession['family'];

/** One record in the event log: the Attempt, Review or session a Harness was started for. */
export interface RecordRef {
  family: RecordFamily;
  id: string;
}

/** Whether cph resumed a crashed Harness by itself, or the human asked for it. */
export type ResumeTrigger = 'automatic' | 'asked';

/** A record's Harness carrying on in its own conversation. It reopens the record if it had ended. */
export type ResumedEvent = {
  type: `${RecordFamily}.resumed`;
  /** The session ID of the conversation reopened. */
  conversation: string;
  trigger: ResumeTrigger;
  /** The wrapper running it from here on. */
  process: ProcessDetails | null;
} & Partial<Record<RecordFamily, string>>;

type ProjectedRecord = (ProjectedAttempt & { family?: undefined }) | (ProjectedReview & { family?: undefined }) | AnyRecordedSession;

function findRecord(projection: Projection, { family, id }: RecordRef): ProjectedRecord | null {
  const records: readonly ProjectedRecord[] =
    family === 'attempt' ? projection.attempts : family === 'review' ? projection.reviews : projection.recordedSessions;
  return records.find((candidate) => candidate.id === id) ?? null;
}

function worktreeOf(record: { started: StoredEvent }): string | null {
  const worktree = record.started['worktree'];
  return typeof worktree === 'string' ? worktree : null;
}

/** What a Resume runs: the record's own conversation, Route and worktree. */
export interface ResumePlan {
  record: RecordRef;
  conversation: string;
  route: Route;
  worktree: string;
  started: StoredEvent;
  /** The prompt the record was started on, which must not be sent again; null when not recorded. */
  startedOn: string | null;
  /** What cph sends once it is open; null when the work was already Finished. */
  message: string | null;
}

/** What a record would be resumed on, or null when no conversation of it was saved. */
export function planResume(store: EventStore, projection: Projection, ref: RecordRef, env: NodeJS.ProcessEnv): ResumePlan | null {
  const record = findRecord(projection, ref);
  const worktree = record === null ? null : worktreeOf(record);
  if (record === null || worktree === null) return null;
  const conversation = newestConversation(store, projection, record, env);
  if (conversation === null) return null;
  return {
    record: ref,
    conversation,
    route: record.route,
    worktree,
    started: record.started,
    startedOn: promptOf(store, record.started),
    message: isFinished(projection, ref, env) ? null : RESUME_MESSAGE,
  };
}

/** Whether the work is Finished, by the page's rule, even once it has ended. A session never is. */
function isFinished(projection: Projection, { family, id }: RecordRef, env: NodeJS.ProcessEnv): boolean {
  const attempt = family === 'attempt' ? projection.attempts.find((candidate) => candidate.id === id) : undefined;
  if (attempt !== undefined) return attemptFinished(projection, attempt, env);
  const review = family === 'review' ? projection.reviews.find((candidate) => candidate.id === id) : undefined;
  return review !== undefined && reviewFinished(projection, review, env);
}

/** The conversation the record was last in: after a `/clear` it is not the one pinned at launch. */
function newestConversation(
  store: EventStore,
  projection: Projection,
  record: ProjectedRecord,
  env: NodeJS.ProcessEnv,
): string | null {
  const newest = ownConversations(store, record, conversationsOf(projection, record, env)).reduce<SavedConversation | null>(
    (found, candidate) => (found === null || candidate.lastActivityAt > found.lastActivityAt ? candidate : found),
    null,
  );
  return newest?.id ?? null;
}

/** Triage runs in the main worktree, among conversations started there by hand. Everything else has its own. */
function sharesItsWorktree(record: ProjectedRecord): boolean {
  return record.family === 'session' && record.kind === 'triage';
}

/**
 * The conversations that are the record's own. A neighbour's can be active in its window: an
 * Attempt's tab may stay open while its Review runs. Claude's are the one pinned at launch, any the
 * record was resumed on, and any a `/clear` in one of those led to. dsh pins none and names no
 * successor, so there they are the ones opened since the record started, or, in the shared main
 * worktree, the one that opens with the record's prompt.
 */
function ownConversations(store: EventStore, record: ProjectedRecord, saved: readonly SavedConversation[]): SavedConversation[] {
  const pinned = pinnedSessionId(record.started);
  const own = withSuccessors([...(pinned === null ? [] : [pinned]), ...resumedConversations(record.resumes)], saved);
  if (pinned !== null) return saved.filter(({ id }) => own.has(id));
  if (!sharesItsWorktree(record)) {
    return saved.filter(({ id, startedAt }) => own.has(id) || startedAt >= record.started.ts);
  }
  const prompt = promptOf(store, record.started);
  return saved.filter(({ id, opening }) => own.has(id) || (prompt !== null && opening?.trim() === prompt.trim()));
}

function promptOf(store: EventStore, started: StoredEvent): string | null {
  const sha256 = fieldsOf(started['prompt'])['sha256'];
  try {
    return typeof sha256 === 'string' ? store.readBlob(sha256) : null;
  } catch {
    return null;
  }
}

/** Logs a Resume, which puts its record back in flight. Nothing already in the log is touched. */
export function recordResume(store: EventStore, plan: ResumePlan, trigger: ResumeTrigger): void {
  const { family, id } = plan.record;
  const event: ResumedEvent = {
    type: `${family}.resumed`,
    [family]: id,
    conversation: plan.conversation,
    trigger,
    process: ownProcess(),
  };
  store.append(event);
}

/**
 * What to resume a record on after its Harness crashed, or null when cph must not do it by itself:
 * the record was ended elsewhere (which Remove anyway does before it stops the Harness), its
 * worktree is gone, its work is Finished, or no conversation was saved.
 */
export function automaticResume(store: EventStore, ref: RecordRef, env: NodeJS.ProcessEnv): ResumePlan | null {
  const plan = resumeInPlace(store, ref, env);
  return plan === null || plan.message === null ? null : plan;
}

/** What to resume a record still in flight on, from its own tab, or null when there is nothing to. */
export function resumeInPlace(store: EventStore, ref: RecordRef, env: NodeJS.ProcessEnv): ResumePlan | null {
  const projection = project(store.readEvents());
  const record = findRecord(projection, ref);
  const worktree = record === null ? null : worktreeOf(record);
  if (record?.open !== true || worktree === null || !existsSync(worktree)) return null;
  return planResume(store, projection, ref, env);
}

/** Where an Attempt or Review stands on being resumed from the page. */
export interface ResumeState {
  /** Whether the Resume button is offered, and why not when it isn't. */
  resume: { available: boolean; reason: string | null };
  /** In flight, but its Harness is gone without anyone ending it. Read from the processes, never recorded. */
  interrupted: boolean;
}

/** Works out `ResumeState`s against the processes running now, which it reads at most once. */
export class ResumeStates {
  constructor(
    private readonly projection: Projection,
    private readonly harnesses = new RunningHarnesses(),
  ) {}

  ofAttempt(attempt: ProjectedAttempt): ResumeState {
    return this.stateOf(attempt, attemptBlocker(attempt) ?? this.sharedBlocker(attempt, attempt));
  }

  ofReview(review: ProjectedReview, attempt: ProjectedAttempt): ResumeState {
    return this.stateOf(review, this.sharedBlocker(review, attempt));
  }

  /** The ids of the in-flight Attempts and Reviews that are Interrupted. */
  interrupted(): Set<string> {
    const open = [...this.projection.attempts, ...this.projection.reviews].filter((record) => record.open);
    return new Set(open.filter((record) => !this.mayRun(record)).map((record) => record.id));
  }

  private stateOf(record: ProjectedAttempt | ProjectedReview, blocker: string | null): ResumeState {
    const running = (blocker === null || record.open) && this.mayRun(record);
    const reason = blocker ?? (running ? 'its Harness may still be running' : null);
    return { resume: { available: reason === null, reason }, interrupted: record.open && !running };
  }

  private sharedBlocker(record: ProjectedAttempt | ProjectedReview, attempt: ProjectedAttempt): string | null {
    const pr = prState(attempt);
    if (pr === 'merged' || pr === 'closed') return `the Attempt's PR is ${pr}`;
    const worktree = worktreeOf(record);
    if (laterStartsOnPath(this.projection, record.started, worktree).length > 0) return 'later work has started in its worktree';
    if (worktree === null || !existsSync(worktree)) return 'its worktree is gone';
    return null;
  }

  private mayRun(record: { started: StoredEvent; resumes: readonly StoredEvent[] }): boolean {
    const worktree = worktreeOf(record);
    return worktree === null || this.harnesses.mayRunIn(canonical(worktree), wrapperOf(record));
  }
}

function attemptBlocker(attempt: ProjectedAttempt): string | null {
  if (attempt.endReason !== null) return `the Attempt was marked ${attempt.endReason}`;
  return attempt.open || attempt.closedTab ? null : 'the Attempt ended at its end menu; mark it instead';
}

/** The wrapper that last ran a record; null for one started before cph recorded it. */
function wrapperOf(record: { started: StoredEvent; resumes: readonly StoredEvent[] }): ProcessDetails | null {
  const { pid, startTicks, bootId } = fieldsOf((record.resumes.at(-1) ?? record.started)['process']);
  return typeof pid === 'number' && typeof startTicks === 'string' && typeof bootId === 'string' ? { pid, startTicks, bootId } : null;
}

/** An Attempt or Review the page asks to Resume. */
export interface ResumeRequest {
  family: ResumableFamily;
  id: string;
}

/**
 * Checks every condition of a Resume the human asked for and says what it would run. The planner
 * asks before it opens a tab, and the wrapper in that tab again before it starts the Harness.
 */
export function checkResume(
  store: EventStore,
  request: ResumeRequest,
  env: NodeJS.ProcessEnv,
  harnesses = new RunningHarnesses(),
): ResumePlan {
  const projection = project(store.readEvents());
  const states = new ResumeStates(projection, harnesses);
  const { family, id } = request;
  const refused = (reason: string): NotResumable => new NotResumable(`cannot resume ${id}: ${reason}`);

  const review = family === 'review' ? projection.reviews.find((candidate) => candidate.id === id) : undefined;
  const attempt = projection.attempts.find((candidate) => candidate.id === (review?.attempt ?? id));
  if (attempt === undefined || (family === 'review' && review === undefined)) {
    throw new NotResumable(`no ${family === 'review' ? 'Review' : 'Attempt'} ${id}`);
  }
  const { reason } = (review === undefined ? states.ofAttempt(attempt) : states.ofReview(review, attempt)).resume;
  if (reason !== null) throw refused(reason);
  const plan = planResume(store, projection, request, env);
  if (plan === null) throw refused('no conversation of it was saved, so there is nothing to resume');
  return plan;
}

/**
 * The launch planner's Resume path: checks the Attempt or Review can be resumed, writes a pending
 * launch naming it, then asks Orca to open a tab in its existing worktree. The wrapper in that tab
 * records the Resume, so when Orca fails nothing has changed.
 */
export function planAndLaunchResume(request: ResumeRequest, options: { env: NodeJS.ProcessEnv; cwd: string }): { launch: PendingResume } {
  const store = new EventStore({ env: options.env });
  const plan = checkResume(store, request, options.env);
  const worktree = canonical(plan.worktree);
  const key = pendingResumeKey(worktree);
  if (waitingOrDropped(store, key) !== null) {
    throw new NotResumable(`cannot resume ${request.id}: a Resume is already waiting for its tab in ${plan.worktree}`);
  }
  for (const other of [pendingReviewKey(worktree), pendingAttemptKey(worktree), pendingWorktreeKey(worktree)]) {
    if (waitingOrDropped(store, other) !== null) {
      throw new NotResumable(`cannot resume ${request.id}: a launch is already waiting for its tab in ${plan.worktree}`);
    }
  }
  const launch = writePendingLaunch<PendingResume>(store, {
    key,
    kind: 'resume',
    family: request.family,
    record: request.id,
    route: routeChoice(plan.route),
    prompt: plan.message ?? '',
  });
  try {
    runCommand(orcaCommand(options.env), agentLaunchArgs(launch.route, plan.worktree, plan.message), {
      cwd: options.cwd,
      env: options.env,
      timeoutMs: 120_000,
    });
  } catch (error) {
    // No tab means nothing will ever pick the record up, so don't strand it.
    deletePendingLaunch(store, key);
    throw error;
  }
  return { launch };
}
