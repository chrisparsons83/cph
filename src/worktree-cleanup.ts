import { existsSync } from 'node:fs';

import { canonical } from './attempt.js';
import { CphError, messageOf } from './errors.js';
import { captureCommand, runCommand, tryRunCommand } from './exec.js';
import { record, stringOrNull } from './json.js';
import { findProject, listWorktrees, localPath, removeWorktree, type ListedWorktree, type Project } from './orca.js';
import { readIssuesByNumber, type Issue } from './issues.js';
import { PrBatch } from './prs.js';
import {
  prState,
  project,
  type CleanupTrigger,
  type ProjectedAttempt,
  type ProjectedReview,
  type ProjectedWorktree,
  type Projection,
  type AnyRecordedSession,
  type WalkthroughCleanupTrigger,
} from './projection.js';
import { isInside, stopProcessesIn, type StoppedProcess } from './processes.js';
import type { EventStore } from './store.js';
import type { ReviewEndedEvent, SessionEndedEvent } from './wrapper.js';

/** Remove anyway was asked for a worktree it doesn't apply to; nothing was touched. */
export class NotRemovable extends CphError {}

/** A finished worktree is gone: its Orca tabs, git worktree, local branch and stray processes. */
export interface WorktreeRemovedEvent {
  type: 'worktree.removed';
  repo: string;
  /** The issue it was cleaned up for: the merged Ticket, or the closed issue; null for a Walkthrough's worktree. */
  issue: number | null;
  /** The Outside PR a Walkthrough's worktree was cleaned up for; absent for an issue's. */
  pr?: number;
  /**
   * The Attempt it was cleaned up by: the merged one, or a closed issue's newest Attempt there.
   * Null for a worktree only Planning sessions recorded.
   */
  attempt: string | null;
  /** What finished it. Events from before closed issues counted have none, and were all merges. */
  trigger?: WalkthroughCleanupTrigger;
  path: string;
  /** The local branch it was on, or null when it was on another branch than the recorded one. */
  branch: string | null;
  /** By Remove anyway, with `orca worktree rm --force`. */
  forced: boolean;
  branchDeleted: boolean;
  processes: StoppedProcess[];
  /** Orca no longer listed it after a Refresh had kept it: someone removed it outside cph. */
  outside?: boolean;
}

/** A Refresh found a finished worktree but left it in place; written when the reason changes. */
export interface WorktreeKeptEvent {
  type: 'worktree.kept';
  repo: string;
  /** As `WorktreeRemovedEvent['issue']`. */
  issue: number | null;
  /** As `WorktreeRemovedEvent['pr']`. */
  pr?: number;
  /** As `WorktreeRemovedEvent['attempt']`. */
  attempt: string | null;
  /** As `WorktreeRemovedEvent['trigger']`. */
  trigger?: WalkthroughCleanupTrigger;
  path: string;
  branch: string | null;
  reason: string;
}

/** A finished worktree, as Orca lists it now. */
interface Candidate {
  repo: string;
  /** Null for a Walkthrough's worktree, which names its `pr` instead. */
  issue: number | null;
  pr?: number;
  attempt: string | null;
  trigger: WalkthroughCleanupTrigger;
  /** Its recorded path. */
  path: string;
  row: ListedWorktree;
  /** The branch its newest Attempt recorded starting on; null when no Attempt ran there. */
  recorded: string | null;
  /**
   * The branch to delete once the worktree is gone: the recorded one, when the worktree is still
   * on it or on a detached HEAD, or the one it is on when nothing was recorded.
   */
  branch: string | null;
  /** PRs whose head, once merged, holds work that removing it would not lose. */
  prs: number[];
}

/**
 * After a Refresh collects a Project: removes each of its finished worktrees when nothing would
 * be lost. A worktree is finished when it is a Ticket's whose `cleanupAttempt` is done with its PR
 * merged, or when an issue an Attempt, Review or Planning session recorded against it is closed.
 * Either ends the open Reviews it finished. A worktree with uncommitted changes, unmerged commits,
 * anything else in flight in it, or another recorded issue still open is kept, and `worktree.kept`
 * says why. Never forces. Issue states come from one batched read.
 */
export function cleanUpFinishedWorktrees(
  store: EventStore,
  repo: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  prs: PrBatch = new PrBatch(env, cwd),
): void {
  const before = project(store.readEvents());
  const merged = cleanupAttempts(before, repo).filter(
    (attempt) => mergedAndDone(attempt) && attempt.worktreeRemoved === null && attempt.worktree !== null,
  );
  // The merge ends each of their Reviews, whatever becomes of the worktree. All of them end before
  // anything is checked, so a worktree two Tickets share is not kept for a Review just ended.
  for (const attempt of merged) {
    endReviewsOf(store, before, attempt, 'merged');
  }
  // A Walkthrough's worktree is cleaned up by its Outside PR instead; see `cleanUpWalkthroughWorktrees`.
  const live = before.worktrees.filter((worktree) => worktree.repo === repo && worktree.pr === null && worktree.removed === null);
  const reviewed = before.reviews.flatMap((review) => {
    const attempt = before.attempts.find((candidate) => candidate.id === review.attempt);
    return review.open && attempt?.repo === repo && attempt.issue !== null ? [attempt] : [];
  });
  if (merged.length === 0 && live.length === 0 && reviewed.length === 0) {
    return;
  }
  const orcaProject = live.length > 0 || merged.length > 0 ? findProject(repo, env, cwd) : undefined;
  const rows = orcaProject === undefined ? [] : listWorktrees(orcaProject.id, env, cwd);
  // Only worktrees Orca still lists, or kept ones it stopped listing, are worth asking GitHub about.
  const listedOrKept = live.filter((worktree) => findListed(rows, worktree.path) !== undefined || worktree.kept !== null);
  const numbers = [...new Set([...listedOrKept.flatMap((worktree) => worktree.issues), ...reviewed.map((attempt) => attempt.issue!)])];
  const issues = readIssuesByNumber(repo, numbers, env, cwd);
  const closed = (issue: number): boolean => issues.get(issue)?.state === 'CLOSED';

  // A closed issue ends the open Reviews of its Attempts, before anything is checked, as a merge does.
  const afterMerges = project(store.readEvents());
  for (const attempt of reviewed.filter((candidate) => closed(candidate.issue!))) {
    endReviewsOf(store, afterMerges, attempt, 'closed');
  }
  if (orcaProject === undefined) {
    return;
  }
  const projection = project(store.readEvents());
  const mainPath = mainPathOf(rows, orcaProject, cwd);
  const mergedPaths: string[] = [];

  // The PRs the checks below ask about come from one batched read (most were read by the sweep).
  prs.ensure(repo, [
    ...merged.flatMap((attempt) => {
      const row = findListed(rows, attempt.worktree!);
      return row === undefined || isMainWorktree(row, orcaProject) ? [] : observedPr(attempt);
    }),
    ...listedOrKept.flatMap((worktree) =>
      worktree.issues.some(closed)
        ? [...worktree.issues.flatMap((number) => issues.get(number)?.linkedPrs.map((pr) => pr.number) ?? []), ...worktree.attempts.flatMap(observedPr)]
        : [],
    ),
  ]);

  for (const attempt of merged) {
    const path = attempt.worktree!;
    mergedPaths.push(path);
    const row = findListed(rows, path);
    if (row === undefined) {
      // Removed outside cph after it was kept: there is nothing left to keep. cph removed nothing,
      // so it stops nothing; a folder Orca merely forgot still holds the work it was kept for.
      if (attempt.worktreeKept !== null && !existsSync(path)) {
        appendRemoved(store, { repo, issue: attempt.issue!, attempt: attempt.id, trigger: 'merged', path, branch: null }, {
          forced: false,
          branchDeleted: false,
          processes: [],
          outside: true,
        });
      }
      continue;
    }
    if (isMainWorktree(row, orcaProject)) {
      continue;
    }
    const candidate = mergedCandidate(attempt, repo, path, row);
    const running = stillRunning(inFlightIn(projection, path));
    const reason = running !== null ? `${running} here` : removeUnlessKept(store, candidate, mainPath, env, cwd, prs);
    if (reason !== null && reason !== attempt.worktreeKept) {
      appendKept(store, candidate, reason);
    }
  }

  for (const worktree of listedOrKept) {
    if (mergedPaths.some((path) => samePath(path, worktree.path))) continue;
    const issue = worktree.issues.find(closed);
    if (issue === undefined) continue;
    const newest = worktree.attempts.findLast((attempt) => attempt.issue === issue) ?? null;
    const row = findListed(rows, worktree.path);
    if (row === undefined) {
      if (!existsSync(worktree.path)) {
        appendRemoved(
          store,
          { repo, issue, attempt: newest?.id ?? null, trigger: 'closed', path: worktree.path, branch: null },
          { forced: false, branchDeleted: false, processes: [], outside: true },
        );
      }
      continue;
    }
    if (isMainWorktree(row, orcaProject)) continue;
    const candidate = closedCandidate(worktree, issue, newest, issues, row);
    const running = stillRunning(inFlightIn(projection, worktree.path));
    const open = worktree.issues.filter((other) => !closed(other));
    const reason =
      running !== null
        ? `${running} here`
        : open.length > 0
          ? `${open.map((other) => `#${other}`).join(', ')} ${open.length === 1 ? 'is' : 'are'} still open`
          : removeUnlessKept(store, candidate, mainPath, env, cwd, prs);
    if (reason !== null && reason !== worktree.kept?.['reason']) {
      appendKept(store, candidate, reason);
    }
  }
}

/**
 * A Refresh of the PRs page or of a Project's board: removes the worktree of every Walkthrough
 * whose Outside PR has since merged or closed, along with its local branch, unless it has
 * uncommitted changes, commits on neither the PR nor the default branch, or a Walkthrough (or
 * anything else) still open in it. Those are kept, and `worktree.kept` says why. It never ends an
 * open Walkthrough and never forces. PR states come from one batched read.
 */
export function cleanUpWalkthroughWorktrees(
  store: EventStore,
  repo: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  prs: PrBatch = new PrBatch(env, cwd),
): void {
  const live = liveWalkthroughWorktrees(project(store.readEvents()), repo);
  if (live.length === 0) {
    return;
  }
  prs.ensure(repo, live.map((worktree) => worktree.pr!));
  const finished = live.flatMap((worktree): Array<{ worktree: ProjectedWorktree; trigger: CleanupTrigger }> => {
    const state = prs.get(repo, worktree.pr!)?.lookup.pr.state ?? null;
    return state === 'merged' || state === 'closed' ? [{ worktree, trigger: state }] : [];
  });
  removeWalkthroughWorktrees(store, repo, finished, env, cwd, prs);
}

/**
 * Once a new Walkthrough's worktree exists: removes the PR's earlier Walkthrough worktrees, by the
 * same rules a merged or closed PR's go by.
 */
export function removeSupersededWalkthroughWorktrees(
  store: EventStore,
  repo: string,
  pr: number,
  newest: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): void {
  const earlier = liveWalkthroughWorktrees(project(store.readEvents()), repo).filter(
    (worktree) => worktree.pr === pr && !samePath(worktree.path, newest),
  );
  const prs = new PrBatch(env, cwd);
  removeWalkthroughWorktrees(store, repo, earlier.map((worktree) => ({ worktree, trigger: 'superseded' as const })), env, cwd, prs);
}

/** A Walkthrough worktree, as Orca lists it now, to remove or keep for its Outside PR. */
function walkthroughCandidate(
  repo: string,
  worktree: ProjectedWorktree,
  row: ListedWorktree,
  trigger: WalkthroughCleanupTrigger,
): Candidate {
  const pr = worktree.pr!;
  return { repo, issue: null, pr, attempt: null, trigger, path: worktree.path, row, recorded: null, branch: row.branch, prs: [pr] };
}

/** The Project's Walkthrough worktrees that are not removed yet. */
function liveWalkthroughWorktrees(projection: Projection, repo: string): ProjectedWorktree[] {
  return projection.worktrees.filter((worktree) => worktree.repo === repo && worktree.pr !== null && worktree.removed === null);
}

function removeWalkthroughWorktrees(
  store: EventStore,
  repo: string,
  finished: ReadonlyArray<{ worktree: ProjectedWorktree; trigger: WalkthroughCleanupTrigger }>,
  env: NodeJS.ProcessEnv,
  cwd: string,
  prs: PrBatch,
): void {
  if (finished.length === 0) {
    return;
  }
  const orcaProject = findProject(repo, env, cwd);
  if (orcaProject === undefined) {
    return;
  }
  const rows = listWorktrees(orcaProject.id, env, cwd);
  const mainPath = mainPathOf(rows, orcaProject, cwd);
  for (const { worktree, trigger } of finished) {
    const projection = project(store.readEvents());
    const subject = { repo, issue: null, pr: worktree.pr!, attempt: null, trigger, path: worktree.path };
    const row = findListed(rows, worktree.path);
    if (row === undefined) {
      if (!existsSync(worktree.path)) {
        appendRemoved(store, { ...subject, branch: null }, { forced: false, branchDeleted: false, processes: [], outside: true });
      }
      continue;
    }
    if (isMainWorktree(row, orcaProject)) continue;
    const candidate = walkthroughCandidate(repo, worktree, row, trigger);
    const running = stillRunning(inFlightIn(projection, worktree.path));
    const reason = running !== null ? `${running} here` : removeWalkthroughUnlessKept(store, candidate, mainPath, env, cwd, prs);
    if (reason !== null && reason !== worktree.kept?.['reason']) {
      appendKept(store, candidate, reason);
    }
  }
}

function removeWalkthroughUnlessKept(
  store: EventStore,
  candidate: Candidate,
  mainPath: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  prs: PrBatch,
): string | null {
  let removed: string;
  try {
    prs.ensure(candidate.repo, candidate.prs);
    // The PR's commits are its head now and each head a Walkthrough here was launched on: after a
    // force-push the worktree still sits on the old head, which is the PR's work, not the human's.
    const heads = [prs.get(candidate.repo, candidate.pr!)?.head ?? null, ...launchedHeads(store, candidate)];
    const reason = walkthroughKeepReason(candidate, heads, env);
    if (reason !== null) {
      return reason;
    }
    removed = detach(candidate, mainPath, { force: false }, env, cwd);
  } catch (error) {
    return messageOf(error);
  }
  finishRemoval(store, candidate, mainPath, removed, { force: false }, env);
  return null;
}

/** The PR heads the Walkthroughs in the worktree were launched on. */
function launchedHeads(store: EventStore, candidate: Candidate): Array<string | null> {
  return project(store.readEvents())
    .walkthroughs.filter((walkthrough) => walkthrough.worktree !== null && samePath(walkthrough.worktree, candidate.path))
    .map((walkthrough) => walkthrough.head);
}

/**
 * The PRs page's Remove anyway, for a Walkthrough worktree a Refresh or a newer Walkthrough kept:
 * it ends any Walkthrough still open there, `via: removed`, then forces the worktree out and
 * deletes its branch. An Attempt in flight there refuses it.
 */
export function removeKeptWalkthroughWorktree(
  store: EventStore,
  repo: string,
  path: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): { removed: true } {
  const projection = project(store.readEvents());
  const worktree = liveWalkthroughWorktrees(projection, repo).find(
    (candidate) => candidate.kept !== null && samePath(candidate.path, path),
  );
  if (worktree === undefined) {
    throw new NotRemovable(`no kept Walkthrough worktree at ${path}`);
  }
  const inFlight = inFlightIn(projection, worktree.path);
  if (inFlight.attempts.length > 0) {
    throw new NotRemovable(`an Attempt is in flight in ${worktree.path}; end it on its Ticket first`);
  }
  const orcaProject = findProject(repo, env, cwd);
  if (orcaProject === undefined) {
    throw new NotRemovable(`${repo} is not one of Orca's repos`);
  }
  const rows = listWorktrees(orcaProject.id, env, cwd);
  const row = findListed(rows, worktree.path);
  if (row === undefined) {
    throw new NotRemovable(`Orca no longer lists ${worktree.path}`);
  }
  if (isMainWorktree(row, orcaProject)) {
    throw new NotRemovable(`${worktree.path} is the repo's main worktree, which is never removed`);
  }
  const kept = worktree.kept!;
  const trigger = kept['trigger'];
  const candidate = walkthroughCandidate(repo, worktree, row, trigger === 'merged' || trigger === 'closed' ? trigger : 'superseded');
  const mainPath = mainPathOf(rows, orcaProject, cwd);
  assertDetachable(candidate, mainPath);
  endInFlightForRemoval(store, inFlight);
  const removed = detach(candidate, mainPath, { force: true }, env, cwd);
  finishRemoval(store, candidate, mainPath, removed, { force: true }, env);
  return { removed: true };
}

function appendKept(store: EventStore, candidate: Candidate, reason: string): void {
  const kept: WorktreeKeptEvent = {
    type: 'worktree.kept',
    repo: candidate.repo,
    issue: candidate.issue,
    ...(candidate.pr === undefined ? {} : { pr: candidate.pr }),
    attempt: candidate.attempt,
    trigger: candidate.trigger,
    path: candidate.path,
    branch: candidate.branch,
    reason,
  };
  store.append(kept);
}

/** Removes the candidate's worktree when nothing would be lost, else returns why it is kept. */
function removeUnlessKept(
  store: EventStore,
  candidate: Candidate,
  mainPath: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  prs: PrBatch,
): string | null {
  let removed: string;
  try {
    const reason = keepReason(candidate, env, prs);
    if (reason !== null) {
      return reason;
    }
    removed = detach(candidate, mainPath, { force: false }, env, cwd);
  } catch (error) {
    // Only a failure before Orca removed the worktree keeps it; one after it is a real error.
    return messageOf(error);
  }
  finishRemoval(store, candidate, mainPath, removed, { force: false }, env);
  return null;
}

/**
 * The page's Remove anyway: the same removal with `--force`, for a worktree a Refresh kept: a
 * merged Ticket's, or one kept for a closed issue. It first ends each Planning session, Retro
 * session and Review still running there, `via: removed`. An Attempt in flight there refuses it,
 * and nothing is ended: only the Ticket detail page can end an Attempt, with an outcome.
 */
export function removeKeptWorktree(
  store: EventStore,
  repo: string,
  issue: number,
  env: NodeJS.ProcessEnv,
  cwd: string,
): { removed: true } {
  const projection = project(store.readEvents());
  const subject = keptSubject(projection, repo, issue);
  if (subject === null) {
    throw new NotRemovable(`no kept worktree for ${repo}#${issue}`);
  }
  const { path } = subject;
  const inFlight = inFlightIn(projection, path);
  if (inFlight.attempts.length > 0) {
    const named = inFlight.attempts.map((attempt) => `Attempt ${attempt.id}`).join(', ');
    throw new NotRemovable(`${named} is in flight in ${path}; end it on its Ticket first`);
  }
  const orcaProject = findProject(repo, env, cwd);
  if (orcaProject === undefined) {
    throw new NotRemovable(`${repo} is not one of Orca's repos`);
  }
  const rows = listWorktrees(orcaProject.id, env, cwd);
  const row = findListed(rows, path);
  if (row === undefined) {
    throw new NotRemovable(`Orca no longer lists ${path}`);
  }
  if (isMainWorktree(row, orcaProject)) {
    throw new NotRemovable(`${path} is the repo's main worktree, which is never removed`);
  }
  const candidate = subject.candidate(row);
  const mainPath = mainPathOf(rows, orcaProject, cwd);
  assertDetachable(candidate, mainPath);
  // Ended before Orca kills their Harnesses, so a later `exit` or `sighup` end changes nothing.
  endInFlightForRemoval(store, inFlight);
  const removed = detach(candidate, mainPath, { force: true }, env, cwd);
  finishRemoval(store, candidate, mainPath, removed, { force: true }, env);
  return { removed: true };
}

/** The issue's kept worktree: its merged Ticket's, else one kept for it as a closed issue. */
function keptSubject(
  projection: Projection,
  repo: string,
  issue: number,
): { path: string; candidate: (row: ListedWorktree) => Candidate } | null {
  const attempt = cleanupAttempts(projection, repo).find((candidate) => candidate.issue === issue);
  // A closed issue's kept event also names its Attempt; only a merged one was kept by the merge rule.
  if (attempt !== undefined && mergedAndDone(attempt) && attempt.worktreeKept !== null && attempt.worktree !== null) {
    const path = attempt.worktree;
    return { path, candidate: (row) => mergedCandidate(attempt, repo, path, row) };
  }
  const worktree = projection.worktrees.find(
    (candidate) => candidate.repo === repo && candidate.kept?.['issue'] === issue && candidate.kept['trigger'] === 'closed',
  );
  if (worktree === undefined) {
    return null;
  }
  const newest = worktree.attempts.findLast((candidate) => candidate.issue === issue) ?? null;
  return { path: worktree.path, candidate: (row) => closedCandidate(worktree, issue, newest, new Map(), row) };
}

/** Each of the Project's Tickets' `cleanupAttempt`, where it has one. */
function cleanupAttempts(projection: Projection, repo: string): ProjectedAttempt[] {
  const histories = new Map<number, ProjectedAttempt[]>();
  for (const attempt of projection.attempts) {
    if (attempt.repo !== repo || attempt.issue === null) continue;
    histories.set(attempt.issue, [...(histories.get(attempt.issue) ?? []), attempt]);
  }
  return [...histories.values()].flatMap((history) => cleanupAttempt(history) ?? []);
}

/**
 * The Attempt a Ticket's worktree is cleaned up by: its newest, by start time. Newer Attempts in
 * flight in that same worktree don't hide the ended one before them, so that keeping the worktree
 * for them is explained. One in flight elsewhere does: the Ticket has moved on.
 */
export function cleanupAttempt(history: readonly ProjectedAttempt[]): ProjectedAttempt | undefined {
  const byStart = [...history].sort((left, right) => left.started.ts.localeCompare(right.started.ts));
  const index = byStart.findLastIndex((attempt) => !attempt.open);
  const ended = byStart[index];
  const sharesWorktree = (newer: ProjectedAttempt): boolean =>
    newer.worktree !== null && ended?.worktree != null && samePath(newer.worktree, ended.worktree);
  return byStart.slice(index + 1).every(sharesWorktree) ? ended : undefined;
}

/**
 * Escalated, abandoned and closed-unmerged Attempts keep their worktree for the next one while
 * their issue is open (ADR 0003); closing it is the other trigger.
 */
function mergedAndDone(attempt: ProjectedAttempt): boolean {
  return attempt.endReason === 'done' && prState(attempt) === 'merged';
}

/** The PR number the Attempt was last seen with, as a list of none or one. */
function observedPr(attempt: ProjectedAttempt): number[] {
  const number = record(attempt.observed?.['pr'])['number'];
  return typeof number === 'number' ? [number] : [];
}

function mergedCandidate(attempt: ProjectedAttempt, repo: string, path: string, row: ListedWorktree): Candidate {
  return {
    repo,
    issue: attempt.issue!,
    attempt: attempt.id,
    trigger: 'merged',
    path,
    row,
    ...branchesOf(stringOrNull(attempt.started['branch']), row),
    prs: observedPr(attempt),
  };
}

/** A worktree kept or removed for its closed `issue`; the PRs it may be level with are its issues' and Attempts'. */
function closedCandidate(
  worktree: ProjectedWorktree,
  issue: number,
  newest: ProjectedAttempt | null,
  issues: ReadonlyMap<number, Issue>,
  row: ListedWorktree,
): Candidate {
  const linked = worktree.issues.flatMap((number) => issues.get(number)?.linkedPrs.map((pr) => pr.number) ?? []);
  const observed = worktree.attempts.flatMap(observedPr);
  const last = worktree.attempts.at(-1);
  return {
    repo: worktree.repo,
    issue,
    attempt: newest?.id ?? null,
    trigger: 'closed',
    path: worktree.path,
    row,
    ...branchesOf(last === undefined ? null : stringOrNull(last.started['branch']), row),
    prs: [...new Set([...linked, ...observed])],
  };
}

function branchesOf(recorded: string | null, row: ListedWorktree): Pick<Candidate, 'recorded' | 'branch'> {
  const branch = row.branch === null ? recorded : recorded === null || recorded === row.branch ? row.branch : null;
  return { recorded, branch };
}

/** The repo's main worktree, where the branch is deleted from: as Orca lists it, else its repo path. */
function mainPathOf(rows: ListedWorktree[], orcaProject: Project, cwd: string): string {
  const main = rows.find((row) => row.isMainWorktree);
  if (main !== undefined) return localPath(main.path);
  return orcaProject.path === null ? cwd : localPath(orcaProject.path);
}

/** Orca's row for the worktree at `path`, which Orca may spell as UNC. */
function findListed(rows: ListedWorktree[], path: string): ListedWorktree | undefined {
  return rows.find((candidate) => samePath(localPath(candidate.path), path));
}

function isMainWorktree(row: ListedWorktree, orcaProject: Project): boolean {
  return row.isMainWorktree || (orcaProject.path !== null && samePath(localPath(row.path), localPath(orcaProject.path)));
}

/** Ends each open Review of the Attempt, which its merged PR or closed issue finished. */
function endReviewsOf(store: EventStore, projection: Projection, attempt: ProjectedAttempt, via: CleanupTrigger): void {
  for (const review of projection.reviews) {
    if (review.open && review.attempt === attempt.id) {
      const ended: ReviewEndedEvent = { type: 'review.ended', review: review.id, via, exitCode: null };
      store.append(ended);
    }
  }
}

/** What is in flight in one worktree. */
interface InFlight {
  attempts: ProjectedAttempt[];
  reviews: ProjectedReview[];
  /** Its Planning sessions, Retro sessions and Walkthroughs. */
  sessions: AnyRecordedSession[];
}

/** What is in flight in `path`: its open Attempts, Reviews, Planning sessions, Retro sessions and Walkthroughs. */
function inFlightIn(projection: Projection, path: string): InFlight {
  const here = (other: string | null): boolean => other !== null && samePath(other, path);
  return {
    attempts: projection.attempts.filter((attempt) => attempt.open && here(attempt.worktree)),
    reviews: projection.reviews.filter((review) => review.open && here(stringOrNull(review.started['worktree']))),
    sessions: projection.recordedSessions.filter((session) => session.open && here(session.worktree)),
  };
}

/** An Attempt is in flight in `path`, so Remove anyway refuses there and the page doesn't offer it. */
export function attemptInFlightIn(projection: Projection, path: string): boolean {
  return inFlightIn(projection, path).attempts.length > 0;
}

/**
 * "a Review is still running", or "an Attempt and a Retro session are still running"; null when
 * nothing is.
 */
function stillRunning(inFlight: InFlight): string | null {
  const kinds = new Set<string>();
  if (inFlight.attempts.length > 0) kinds.add('an Attempt');
  if (inFlight.reviews.length > 0) kinds.add('a Review');
  for (const session of inFlight.sessions) {
    kinds.add(SESSION_NAMES[session.family]);
  }
  const names = [...kinds];
  if (names.length === 0) return null;
  const listed = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return `${listed} ${names.length === 1 ? 'is' : 'are'} still running`;
}

const SESSION_NAMES: Record<AnyRecordedSession['family'], string> = {
  session: 'a Planning session',
  retro: 'a Retro session',
  walkthrough: 'a Walkthrough',
};

/** Remove anyway's ends: each Review, Planning session, Retro session and Walkthrough in flight, `via: removed`. */
function endInFlightForRemoval(store: EventStore, inFlight: InFlight): void {
  for (const review of inFlight.reviews) {
    const ended: ReviewEndedEvent = { type: 'review.ended', review: review.id, via: 'removed', exitCode: null };
    store.append(ended);
  }
  for (const session of inFlight.sessions) {
    const ended: SessionEndedEvent =
      session.family === 'retro'
        ? { type: 'retro.ended', retro: session.id, via: 'removed', exitCode: null }
        : session.family === 'walkthrough'
          ? { type: 'walkthrough.ended', walkthrough: session.id, via: 'removed', exitCode: null }
          : { type: 'session.ended', session: session.id, via: 'removed', exitCode: null };
    store.append(ended);
  }
}

/** Why removing the worktree could lose work, or null when it can't. */
function keepReason(candidate: Candidate, env: NodeJS.ProcessEnv, prs: PrBatch): string | null {
  const { path, row, recorded } = candidate;
  if (row.branch !== null && recorded !== null && row.branch !== recorded) {
    return `it is on ${row.branch}, not ${recorded}`;
  }
  const status = runCommand('git', ['status', '--porcelain'], { cwd: path, env });
  if (status.stdout.trim() !== '') {
    return 'uncommitted changes';
  }
  // On a detached HEAD the branch is still deleted, so its commits count too.
  const refs = ['HEAD'];
  if (row.branch === null && candidate.branch !== null && hasBranch(candidate.branch, path, env)) {
    refs.push(`refs/heads/${candidate.branch}`);
  }
  return candidate.trigger === 'merged'
    ? unmergedForMerge(candidate, refs, env, prs)
    : unmergedForClosed(candidate, refs, env, prs);
}

/** Why removing a Walkthrough's worktree could lose work, or null when it can't. */
function walkthroughKeepReason(candidate: Candidate, heads: ReadonlyArray<string | null>, env: NodeJS.ProcessEnv): string | null {
  const { path, row } = candidate;
  const status = runCommand('git', ['status', '--porcelain'], { cwd: path, env });
  if (status.stdout.trim() !== '') {
    return 'uncommitted changes';
  }
  const refs = ['HEAD'];
  if (row.branch === null && candidate.branch !== null && hasBranch(candidate.branch, path, env)) {
    refs.push(`refs/heads/${candidate.branch}`);
  }
  const tips = [
    tryRunCommand('git', ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD^{commit}'], { cwd: path, env })?.stdout.trim(),
    ...heads,
  ].filter((tip): tip is string => typeof tip === 'string' && tip !== '');
  for (const ref of refs) {
    const contained = tips.some(
      (tip) => captureCommand('git', ['merge-base', '--is-ancestor', ref, tip], { cwd: path, env }).status === 0,
    );
    if (!contained) {
      return 'commits on neither the PR nor the default branch';
    }
  }
  return null;
}

/** A merge's rule: every ref is in the merged PR's head. */
function unmergedForMerge(candidate: Candidate, refs: string[], env: NodeJS.ProcessEnv, prs: PrBatch): string | null {
  const pr = prOf(candidate, candidate.prs[0], prs);
  const head = pr?.head ?? null;
  if (head === null) {
    return "GitHub didn't give the PR's head commit";
  }
  for (const ref of refs) {
    const ancestor = captureCommand('git', ['merge-base', '--is-ancestor', ref, head], { cwd: candidate.path, env });
    if (ancestor.status === 1) {
      return "commits the PR doesn't have";
    }
    if (ancestor.status !== 0) {
      return "the PR's head commit isn't in this clone";
    }
  }
  return null;
}

/** A closed issue's rule: every ref is on the default branch's remote-tracking ref or in a merged PR's head. */
function unmergedForClosed(candidate: Candidate, refs: string[], env: NodeJS.ProcessEnv, prs: PrBatch): string | null {
  const { path } = candidate;
  const tips = [
    tryRunCommand('git', ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD^{commit}'], { cwd: path, env })?.stdout.trim(),
    ...candidate.prs.map((number) => prOf(candidate, number, prs)).flatMap((pr) => (pr?.state === 'MERGED' ? [pr.head] : [])),
  ].filter((tip): tip is string => typeof tip === 'string' && tip !== '');
  for (const ref of refs) {
    const contained = tips.some(
      (tip) => captureCommand('git', ['merge-base', '--is-ancestor', ref, tip], { cwd: path, env }).status === 0,
    );
    if (!contained) {
      return 'commits on neither the default branch nor a merged PR';
    }
  }
  return null;
}

function hasBranch(branch: string, cwd: string, env: NodeJS.ProcessEnv): boolean {
  return captureCommand('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd, env }).status === 0;
}

/** A PR's state and head commit, from the batched read; null when GitHub can't say. */
function prOf(candidate: Candidate, number: number | undefined, prs: PrBatch): { state: string | null; head: string } | null {
  if (number === undefined) {
    return null;
  }
  prs.ensure(candidate.repo, [number]);
  const details = prs.get(candidate.repo, number);
  if (details === undefined || details === null || details.head === null) {
    return null;
  }
  return { state: details.lookup.pr.state?.toUpperCase() ?? null, head: details.head };
}

/**
 * Orca removes the worktree, its tabs and terminals. Returns the worktree's real path, which
 * `finishRemoval` stops processes under.
 */
function detach(
  candidate: Candidate,
  mainPath: string,
  options: { force: boolean },
  env: NodeJS.ProcessEnv,
  cwd: string,
): string {
  // Read before Orca deletes the folder, since a process's working directory is its real path.
  const real = assertDetachable(candidate, mainPath);
  if (isInside(canonical(process.cwd()), real)) {
    // cph itself runs from this worktree (`cph ui --dev` started there): it moves out first.
    process.chdir(mainPath);
  }
  const orcaCwd = isInside(canonical(cwd), real) ? mainPath : cwd;
  removeWorktree(candidate.row.id, options, env, orcaCwd);
  return real;
}

/**
 * Refuses when there is no main worktree outside `candidate` to delete its branch from; else its
 * real path.
 */
function assertDetachable(candidate: Candidate, mainPath: string): string {
  const real = canonical(candidate.path);
  if (isInside(canonical(mainPath), real)) {
    throw new NotRemovable(`no main worktree to delete ${candidate.branch ?? 'the branch'} from`);
  }
  return real;
}

/** Once Orca removed the worktree: the branch goes, then anything still running in it. */
function finishRemoval(
  store: EventStore,
  candidate: Candidate,
  mainPath: string,
  real: string,
  options: { force: boolean },
  env: NodeJS.ProcessEnv,
): void {
  // Its commits are in a merged PR or on the default branch (or it was forced), so a squash
  // merge's "not fully merged" refusal doesn't apply.
  const branchDeleted =
    candidate.branch !== null && tryRunCommand('git', ['branch', '-D', candidate.branch], { cwd: mainPath, env }) !== null;
  appendRemoved(store, candidate, {
    forced: options.force,
    branchDeleted,
    processes: stopProcessesIn(real),
  });
}

function appendRemoved(
  store: EventStore,
  subject: Pick<Candidate, 'repo' | 'issue' | 'pr' | 'attempt' | 'trigger' | 'path' | 'branch'>,
  outcome: Pick<WorktreeRemovedEvent, 'forced' | 'branchDeleted' | 'processes' | 'outside'>,
): void {
  const removed: WorktreeRemovedEvent = {
    type: 'worktree.removed',
    repo: subject.repo,
    issue: subject.issue,
    ...(subject.pr === undefined ? {} : { pr: subject.pr }),
    attempt: subject.attempt,
    trigger: subject.trigger,
    path: subject.path,
    branch: subject.branch,
    ...outcome,
  };
  store.append(removed);
}

function samePath(left: string, right: string): boolean {
  return canonical(left) === canonical(right);
}
