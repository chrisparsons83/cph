import { existsSync } from 'node:fs';

import { canonical } from './attempt.js';
import { CphError, messageOf } from './errors.js';
import { captureCommand, runCommand, tryRunCommand } from './exec.js';
import { parseJsonOutput, record, stringOrNull } from './json.js';
import { findProject, listWorktrees, localPath, removeWorktree, type ListedWorktree, type Project } from './orca.js';
import { prState, project, type ProjectedAttempt, type Projection } from './projection.js';
import { isInside, stopProcessesIn, type StoppedProcess } from './processes.js';
import type { EventStore } from './store.js';
import type { ReviewEndedEvent } from './wrapper.js';

/** Remove anyway was asked for a worktree it doesn't apply to; nothing was touched. */
export class NotRemovable extends CphError {}

/** A merged Ticket's worktree is gone: its Orca tabs, git worktree, local branch and stray processes. */
export interface WorktreeRemovedEvent {
  type: 'worktree.removed';
  repo: string;
  issue: number;
  /** The Ticket's newest ended Attempt, whose PR merged. */
  attempt: string;
  path: string;
  /** The local branch it was on, or null when it was on another branch than the Attempt's. */
  branch: string | null;
  /** By Remove anyway, with `orca worktree rm --force`. */
  forced: boolean;
  branchDeleted: boolean;
  processes: StoppedProcess[];
  /** Orca no longer listed it after a Refresh had kept it: someone removed it outside cph. */
  outside?: boolean;
}

/** A Refresh found a merged Ticket's worktree but left it in place; written when the reason changes. */
export interface WorktreeKeptEvent {
  type: 'worktree.kept';
  repo: string;
  issue: number;
  attempt: string;
  path: string;
  branch: string | null;
  reason: string;
}

/** A Ticket whose newest ended Attempt merged, with its worktree as Orca lists it now. */
interface Candidate {
  attempt: ProjectedAttempt;
  repo: string;
  issue: number;
  /** The Attempt's recorded worktree path. */
  path: string;
  row: ListedWorktree;
  /** The branch the Attempt recorded starting on. */
  recorded: string | null;
  /**
   * The branch to delete once the worktree is gone: the Attempt's, when the worktree is still on
   * it or on a detached HEAD.
   */
  branch: string | null;
}

/**
 * After a Refresh collects a Project: removes the worktree of each of its Tickets whose
 * `cleanupAttempt` is done with its PR merged, when nothing would be lost. That merge ends the
 * Attempt's open Review. A worktree with uncommitted changes, commits the PR doesn't have, or
 * anything else in flight in it is kept, and `worktree.kept` says why. Never forces.
 */
export function cleanUpMergedWorktrees(store: EventStore, repo: string, env: NodeJS.ProcessEnv, cwd: string): void {
  const before = project(store.readEvents());
  const merged = cleanupAttempts(before, repo).filter(
    (attempt) => mergedAndDone(attempt) && attempt.worktreeRemoved === null && attempt.worktree !== null,
  );
  if (merged.length === 0) {
    return;
  }
  // The merge ends each of their Reviews, whatever becomes of the worktree. All of them end before
  // anything is checked, so a worktree two Tickets share is not kept for a Review just ended.
  for (const attempt of merged) {
    endReviewsOf(store, before, attempt);
  }
  const projection = project(store.readEvents());
  const orcaProject = findProject(repo, env, cwd);
  if (orcaProject === undefined) {
    return;
  }
  const rows = listWorktrees(orcaProject.id, env, cwd);

  for (const attempt of merged) {
    const path = attempt.worktree!;
    const row = findListed(rows, path);
    if (row === undefined) {
      // Removed outside cph after it was kept: there is nothing left to keep. cph removed nothing,
      // so it stops nothing; a folder Orca merely forgot still holds the work it was kept for.
      if (attempt.worktreeKept !== null && !existsSync(path)) {
        appendRemoved(store, { attempt, repo, issue: attempt.issue!, path, branch: null }, {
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
    const candidate = candidateOf(attempt, repo, path, row);
    const mainPath = mainPathOf(rows, orcaProject, cwd);
    const inFlight = inFlightIn(projection, path);
    const reason =
      inFlight.length > 0
        ? `${stillRunning(inFlight)} here`
        : removeUnlessKept(store, candidate, mainPath, env, cwd);
    if (reason !== null && reason !== attempt.worktreeKept) {
      const kept: WorktreeKeptEvent = {
        type: 'worktree.kept',
        repo,
        issue: candidate.issue,
        attempt: attempt.id,
        path,
        branch: candidate.branch,
        reason,
      };
      store.append(kept);
    }
  }
}

/** Removes the candidate's worktree when nothing would be lost, else returns why it is kept. */
function removeUnlessKept(
  store: EventStore,
  candidate: Candidate,
  mainPath: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): string | null {
  let removed: string;
  try {
    const reason = keepReason(candidate, env);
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

/** The page's Remove anyway: the same removal with `--force`, for a worktree a Refresh kept. */
export function removeKeptWorktree(
  store: EventStore,
  repo: string,
  issue: number,
  env: NodeJS.ProcessEnv,
  cwd: string,
): { removed: true } {
  const projection = project(store.readEvents());
  const attempt = cleanupAttempts(projection, repo).find((candidate) => candidate.issue === issue);
  if (attempt === undefined || attempt.worktreeKept === null || attempt.worktree === null) {
    throw new NotRemovable(`no kept worktree for ${repo}#${issue}`);
  }
  const path = attempt.worktree;
  const inFlight = inFlightIn(projection, path);
  if (inFlight.length > 0) {
    throw new NotRemovable(`${stillRunning(inFlight)} in ${path}`);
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
  const candidate = candidateOf(attempt, repo, path, row);
  const mainPath = mainPathOf(rows, orcaProject, cwd);
  const removed = detach(candidate, mainPath, { force: true }, env, cwd);
  finishRemoval(store, candidate, mainPath, removed, { force: true }, env);
  return { removed: true };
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

/** Escalated, abandoned and closed-unmerged Attempts keep their worktree for the next one (ADR 0003). */
function mergedAndDone(attempt: ProjectedAttempt): boolean {
  return attempt.endReason === 'done' && prState(attempt) === 'merged';
}

function candidateOf(attempt: ProjectedAttempt, repo: string, path: string, row: ListedWorktree): Candidate {
  const recorded = stringOrNull(attempt.started['branch']);
  const branch = row.branch === null ? recorded : recorded === null || recorded === row.branch ? row.branch : null;
  return { attempt, repo, issue: attempt.issue!, path, row, recorded, branch };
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

/** Ends each open Review of a merged Attempt, which its merged PR finished. */
function endReviewsOf(store: EventStore, projection: Projection, attempt: ProjectedAttempt): void {
  for (const review of projection.reviews) {
    if (review.open && review.attempt === attempt.id) {
      const ended: ReviewEndedEvent = { type: 'review.ended', review: review.id, via: 'merged', exitCode: null };
      store.append(ended);
    }
  }
}

/** What is in flight in `path`, by kind: an Attempt, a Review, a Planning session or a Retro session. */
function inFlightIn(projection: Projection, path: string): string[] {
  const kinds = new Set<string>();
  const here = (other: string | null): boolean => other !== null && samePath(other, path);
  if (projection.attempts.some((attempt) => attempt.open && here(attempt.worktree))) {
    kinds.add('an Attempt');
  }
  if (projection.reviews.some((review) => review.open && here(stringOrNull(review.started['worktree'])))) {
    kinds.add('a Review');
  }
  for (const session of projection.recordedSessions) {
    if (session.open && here(session.worktree)) {
      kinds.add(session.family === 'retro' ? 'a Retro session' : 'a Planning session');
    }
  }
  return [...kinds];
}

/** "a Review is still running", or "an Attempt and a Retro session are still running". */
function stillRunning(kinds: string[]): string {
  const names = kinds.length === 1 ? kinds[0]! : `${kinds.slice(0, -1).join(', ')} and ${kinds.at(-1)}`;
  return `${names} ${kinds.length === 1 ? 'is' : 'are'} still running`;
}

/** Why removing the worktree could lose work, or null when it can't. */
function keepReason(candidate: Candidate, env: NodeJS.ProcessEnv): string | null {
  const { path, row, recorded } = candidate;
  if (row.branch !== null && recorded !== null && row.branch !== recorded) {
    return `it is on ${row.branch}, not ${recorded}`;
  }
  const status = runCommand('git', ['status', '--porcelain'], { cwd: path, env });
  if (status.stdout.trim() !== '') {
    return 'uncommitted changes';
  }
  const head = prHead(candidate, env);
  if (head === null) {
    return "GitHub didn't give the PR's head commit";
  }
  // On a detached HEAD the branch is still deleted, so its commits count too.
  const refs = ['HEAD'];
  if (row.branch === null && candidate.branch !== null && hasBranch(candidate.branch, path, env)) {
    refs.push(`refs/heads/${candidate.branch}`);
  }
  for (const ref of refs) {
    const ancestor = captureCommand('git', ['merge-base', '--is-ancestor', ref, head], { cwd: path, env });
    if (ancestor.status === 1) {
      return "commits the PR doesn't have";
    }
    if (ancestor.status !== 0) {
      return "the PR's head commit isn't in this clone";
    }
  }
  return null;
}

function hasBranch(branch: string, cwd: string, env: NodeJS.ProcessEnv): boolean {
  return captureCommand('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd, env }).status === 0;
}

/** The merged PR's head commit, from GitHub. */
function prHead(candidate: Candidate, env: NodeJS.ProcessEnv): string | null {
  const number = record(candidate.attempt.observed?.['pr'])['number'];
  if (typeof number !== 'number') {
    return null;
  }
  const viewed = tryRunCommand('gh', ['pr', 'view', String(number), '--repo', candidate.repo, '--json', 'headRefOid'], {
    cwd: candidate.path,
    env,
  });
  if (viewed === null) {
    return null;
  }
  return stringOrNull(record(parseJsonOutput(viewed.stdout, `gh pr view ${number}`))['headRefOid']);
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
  const real = canonical(candidate.path);
  if (isInside(canonical(mainPath), real)) {
    throw new NotRemovable(`no main worktree to delete ${candidate.branch ?? 'the branch'} from`);
  }
  if (isInside(canonical(process.cwd()), real)) {
    // cph itself runs from this worktree (`cph ui --dev` started there): it moves out first.
    process.chdir(mainPath);
  }
  const orcaCwd = isInside(canonical(cwd), real) ? mainPath : cwd;
  removeWorktree(candidate.row.id, options, env, orcaCwd);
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
  // GitHub reported the PR merged, so a squash merge's "not fully merged" refusal doesn't apply.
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
  subject: Pick<Candidate, 'attempt' | 'repo' | 'issue' | 'path' | 'branch'>,
  outcome: Pick<WorktreeRemovedEvent, 'forced' | 'branchDeleted' | 'processes' | 'outside'>,
): void {
  const removed: WorktreeRemovedEvent = {
    type: 'worktree.removed',
    repo: subject.repo,
    issue: subject.issue,
    attempt: subject.attempt.id,
    path: subject.path,
    branch: subject.branch,
    ...outcome,
  };
  store.append(removed);
}

function samePath(left: string, right: string): boolean {
  return canonical(left) === canonical(right);
}
