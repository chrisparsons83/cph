import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';

import { canonical } from './attempt.js';
import { CphError, messageOf } from './errors.js';
import { captureCommand, runCommand, tryRunCommand } from './exec.js';
import { parseJsonOutput, record, stringOrNull } from './json.js';
import { listProjects, listWorktrees, localPath, removeWorktree, type ListedWorktree, type Project } from './orca.js';
import { prState, project, type ProjectedAttempt, type Projection } from './projection.js';
import type { EventStore } from './store.js';

/** Remove anyway was asked for a worktree it doesn't apply to; nothing was touched. */
export class NotRemovable extends CphError {}

/** How long a stray process gets after SIGTERM before SIGKILL. */
const TERM_GRACE_MS = 3_000;

/** A process left running in a removed worktree, as `worktree.removed` records it. */
export interface StoppedProcess {
  pid: number;
  command: string;
}

/** A merged Ticket's worktree is gone: its Orca tabs, git worktree, local branch and stray processes. */
export interface WorktreeRemovedEvent {
  type: 'worktree.removed';
  repo: string;
  issue: number;
  /** The Ticket's newest Attempt, whose PR merged. */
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

/** A Ticket whose newest Attempt merged, with its worktree as Orca lists it now. */
interface Candidate {
  attempt: ProjectedAttempt;
  repo: string;
  issue: number;
  /** The Attempt's recorded worktree path. */
  path: string;
  row: ListedWorktree;
  /** The branch to delete once the worktree is gone: the Attempt's, when the worktree is still on it. */
  branch: string | null;
}

/**
 * After a Refresh collects a Project: removes the worktree of each of its Tickets whose newest
 * Attempt is done with its PR merged, when nothing would be lost. A worktree with uncommitted
 * changes, or commits the PR doesn't have, is kept and `worktree.kept` says why. Never forces.
 */
export function cleanUpMergedWorktrees(store: EventStore, repo: string, env: NodeJS.ProcessEnv, cwd: string): void {
  const projection = project(store.readEvents());
  const merged = newestAttempts(projection, repo).filter(
    (attempt) => mergedAndDone(attempt) && attempt.worktreeRemoved === null && attempt.worktree !== null,
  );
  if (merged.length === 0) {
    return;
  }
  const orcaProject = listProjects(env, cwd).find((candidate) => candidate.repo === repo);
  if (orcaProject === undefined) {
    return;
  }
  const rows = listWorktrees(orcaProject.id, env, cwd);

  for (const attempt of merged) {
    const path = attempt.worktree!;
    const row = rows.find((candidate) => samePath(localPath(candidate.path), path));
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
    if (isMainWorktree(row, orcaProject) || inFlightIn(projection, path)) {
      continue;
    }
    const candidate = candidateOf(attempt, repo, path, row);
    let reason: string | null;
    try {
      reason = keepReason(candidate, env);
      if (reason === null) {
        remove(store, candidate, mainPathOf(rows, orcaProject, cwd), { force: false }, env, cwd);
      }
    } catch (error) {
      reason = messageOf(error);
    }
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

/** The page's Remove anyway: the same removal with `--force`, for a worktree a Refresh kept. */
export function removeKeptWorktree(
  store: EventStore,
  repo: string,
  issue: number,
  env: NodeJS.ProcessEnv,
  cwd: string,
): { removed: true } {
  const projection = project(store.readEvents());
  const attempt = newestAttempts(projection, repo).find((candidate) => candidate.issue === issue);
  if (attempt === undefined || attempt.worktreeKept === null || attempt.worktree === null) {
    throw new NotRemovable(`no kept worktree for ${repo}#${issue}`);
  }
  const path = attempt.worktree;
  if (inFlightIn(projection, path)) {
    throw new NotRemovable(`something is in flight in ${path}`);
  }
  const orcaProject = listProjects(env, cwd).find((candidate) => candidate.repo === repo);
  if (orcaProject === undefined) {
    throw new NotRemovable(`${repo} is not one of Orca's repos`);
  }
  const rows = listWorktrees(orcaProject.id, env, cwd);
  const row = rows.find((candidate) => samePath(localPath(candidate.path), path));
  if (row === undefined) {
    throw new NotRemovable(`Orca no longer lists ${path}`);
  }
  if (isMainWorktree(row, orcaProject)) {
    throw new NotRemovable(`${path} is the repo's main worktree, which is never removed`);
  }
  remove(store, candidateOf(attempt, repo, path, row), mainPathOf(rows, orcaProject, cwd), { force: true }, env, cwd);
  return { removed: true };
}

/** Each of the Project's Tickets' newest Attempt, by start time. */
function newestAttempts(projection: Projection, repo: string): ProjectedAttempt[] {
  const newest = new Map<number, ProjectedAttempt>();
  for (const attempt of projection.attempts) {
    if (attempt.repo !== repo || attempt.issue === null) continue;
    const seen = newest.get(attempt.issue);
    if (seen === undefined || attempt.started.ts >= seen.started.ts) {
      newest.set(attempt.issue, attempt);
    }
  }
  return [...newest.values()];
}

/** Escalated, abandoned and closed-unmerged Attempts keep their worktree for the next one (ADR 0003). */
function mergedAndDone(attempt: ProjectedAttempt): boolean {
  return attempt.endReason === 'done' && prState(attempt) === 'merged';
}

function candidateOf(attempt: ProjectedAttempt, repo: string, path: string, row: ListedWorktree): Candidate {
  const recorded = stringOrNull(attempt.started['branch']);
  const branch = row.branch !== null && (recorded === null || recorded === row.branch) ? row.branch : null;
  return { attempt, repo, issue: attempt.issue!, path, row, branch };
}

/** The repo's main worktree, where the branch is deleted from: as Orca lists it, else its repo path. */
function mainPathOf(rows: ListedWorktree[], orcaProject: Project, cwd: string): string {
  const main = rows.find((row) => row.isMainWorktree);
  if (main !== undefined) return localPath(main.path);
  return orcaProject.path === null ? cwd : localPath(orcaProject.path);
}

function isMainWorktree(row: ListedWorktree, orcaProject: Project): boolean {
  return row.isMainWorktree || (orcaProject.path !== null && samePath(localPath(row.path), localPath(orcaProject.path)));
}

/** An Attempt, Review, Planning session or Retro session still running in `path`. */
function inFlightIn(projection: Projection, path: string): boolean {
  const open = [
    ...projection.attempts.filter((attempt) => attempt.open).map((attempt) => attempt.worktree),
    ...projection.reviews.filter((review) => review.open).map((review) => stringOrNull(review.started['worktree'])),
    ...projection.recordedSessions.filter((session) => session.open).map((session) => session.worktree),
  ];
  return open.some((other) => other !== null && samePath(other, path));
}

/** Why removing the worktree could lose work, or null when it can't. */
function keepReason(candidate: Candidate, env: NodeJS.ProcessEnv): string | null {
  const { path, row, attempt } = candidate;
  const recorded = stringOrNull(attempt.started['branch']);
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
  const ancestor = captureCommand('git', ['merge-base', '--is-ancestor', 'HEAD', head], { cwd: path, env });
  if (ancestor.status === 1) {
    return "commits the PR doesn't have";
  }
  if (ancestor.status !== 0) {
    return "the PR's head commit isn't in this clone";
  }
  return null;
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

/** Orca removes the worktree; then the branch goes, then anything still running in it. */
function remove(
  store: EventStore,
  candidate: Candidate,
  mainPath: string,
  options: { force: boolean },
  env: NodeJS.ProcessEnv,
  cwd: string,
): void {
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

/**
 * Stops every process whose working directory is inside `path`: SIGTERM, then SIGKILL for any
 * still alive after a grace period. This process and its ancestors are never signalled.
 */
export function stopProcessesIn(path: string): StoppedProcess[] {
  const spared = ancestry(process.pid);
  const found = listProcesses().filter(
    (entry) => !spared.has(entry.pid) && isInside(entry.cwd, path),
  );
  const stopped: StoppedProcess[] = [];
  for (const entry of found) {
    if (signal(entry.pid, 'SIGTERM')) {
      stopped.push({ pid: entry.pid, command: entry.command });
    }
  }
  const deadline = Date.now() + TERM_GRACE_MS;
  let alive = stopped.filter((entry) => isAlive(entry.pid));
  while (alive.length > 0 && Date.now() < deadline) {
    sleep(100);
    alive = alive.filter((entry) => isAlive(entry.pid));
  }
  for (const entry of alive) {
    signal(entry.pid, 'SIGKILL');
  }
  return stopped;
}

function listProcesses(): Array<{ pid: number; cwd: string; command: string }> {
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    if (!/^\d+$/.test(entry)) return [];
    try {
      // A deleted directory reads back with this suffix.
      const cwd = readlinkSync(`/proc/${entry}/cwd`).replace(/ \(deleted\)$/, '');
      const command = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').join(' ').trim();
      return [{ pid: Number(entry), cwd, command }];
    } catch {
      // Gone already, or not ours to read.
      return [];
    }
  });
}

/** `pid` and every process above it. */
function ancestry(pid: number): Set<number> {
  const result = new Set<number>();
  let current = pid;
  while (current > 1 && !result.has(current)) {
    result.add(current);
    const parent = parentOf(current);
    if (parent === null) break;
    current = parent;
  }
  return result;
}

function parentOf(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name is in parentheses and may hold spaces; the parent pid is two fields after it.
    const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    return Number.isInteger(parent) ? parent : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}

function signal(pid: number, name: NodeJS.Signals): boolean {
  try {
    process.kill(pid, name);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** `path` is `folder` or somewhere under it. */
function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

function samePath(left: string, right: string): boolean {
  return canonical(left) === canonical(right);
}
