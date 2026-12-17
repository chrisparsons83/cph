import { canonical } from './attempt.js';
import { configFromEnv } from './config.js';
import { CphError, messageOf } from './errors.js';
import { runCommand, tryRunCommand } from './exec.js';
import type { GithubCache } from './github-cache.js';
import { agentLaunchArgs } from './launch.js';
import { listProjects, localPath, orcaCommand, type Project } from './orca.js';
import type { OutsidePr } from './outside-prs.js';
import {
  deletePendingLaunch,
  isWalkthroughRecord,
  pendingKeys,
  pendingWorktreeKey,
  readPendingLaunch,
  stillWaiting,
  writePendingLaunch,
  type PendingWalkthrough,
} from './pending.js';
import { createUnlinkedWorktree, NotPlannable, type PlanningOptions } from './planning.js';
import { project, type Projection } from './projection.js';
import { EventStore } from './store.js';
import { removeSupersededWalkthroughWorktrees } from './worktree-cleanup.js';

/** A Walkthrough asked for on a PR that isn't an open Outside PR, or that one is already under way for. */
export class NotWalkable extends CphError {}

export interface WalkthroughRequest {
  repo: string;
  pr: number;
}

/** `owner/repo#N`, the key the page and the refusal use for one Outside PR. */
export function outsidePrKey(repo: string, pr: number): string {
  return `${repo}#${pr}`;
}

/** The Outside PRs with a Walkthrough open, or launched and still waiting for its tab, by `outsidePrKey`. */
export function walkthroughsUnderway(store: EventStore, projection: Projection = project(store.readEvents())): Set<string> {
  const keys = new Set<string>();
  for (const walkthrough of projection.walkthroughs) {
    if (walkthrough.open && walkthrough.repo !== null && walkthrough.pr !== null) keys.add(outsidePrKey(walkthrough.repo, walkthrough.pr));
  }
  for (const record of waitingRecords(store)) {
    if (stillWaiting(record)) keys.add(outsidePrKey(record.project.repo, record.pr));
  }
  return keys;
}

/**
 * When the newest Walkthrough ended, or null when none has. A Walkthrough may have posted a
 * review, so an Outside PRs read older than this is stale.
 */
export function lastWalkthroughEnd(projection: Projection): string | null {
  return projection.walkthroughs.reduce<string | null>(
    (newest, walkthrough) => (walkthrough.ended !== null && (newest === null || walkthrough.ended.ts > newest) ? walkthrough.ended.ts : newest),
    null,
  );
}

/**
 * The launch planner's Walkthrough path: `/review-pr <number>` on the fixed Planning Route, in a
 * fresh worktree of the PR's Project linked to the PR. The pending record is written before Orca
 * opens the tab. Once the new worktree exists, the PR's earlier Walkthrough worktrees go.
 */
export function planAndLaunchWalkthrough(
  request: WalkthroughRequest,
  options: PlanningOptions & { cache: GithubCache },
): { launch: PendingWalkthrough } {
  const { env, cwd } = options;
  const projects = listProjects(env, cwd);
  const orcaProject = projects.find((candidate) => candidate.repo === request.repo);
  if (orcaProject === undefined) {
    throw new NotWalkable(`${request.repo} is not one of Orca's repos`);
  }
  const pr = options.cache
    .outsidePrs(projects.map((candidate) => candidate.repo), env, cwd)
    .prs.find((candidate) => candidate.repo === request.repo && candidate.number === request.pr);
  if (pr === undefined) {
    throw new NotWalkable(`${outsidePrKey(request.repo, request.pr)} is not an open Outside PR; refresh the page`);
  }
  const store = new EventStore({ env });
  refuseSecondWalkthrough(store, pr);

  const { extra, head } = worktreePlan(orcaProject, pr, env);
  const prompt = `/review-pr ${pr.number}`;
  const path = createUnlinkedWorktree(orcaProject, `walkthrough-${pr.number}`, prompt, options, extra);
  const launch = writePendingLaunch<PendingWalkthrough>(store, {
    key: pendingWorktreeKey(canonical(localPath(path))),
    kind: 'walkthrough',
    project: { repo: pr.repo },
    pr: pr.number,
    head,
    fork: pr.fork,
    route: configFromEnv(env).planning,
    prompt,
  });
  try {
    runCommand(orcaCommand(env), agentLaunchArgs(launch.route, path, prompt), { cwd, env, timeoutMs: 120_000 });
  } catch (error) {
    // No tab means nothing will ever pick the record up, so don't strand it.
    deletePendingLaunch(store, launch.key);
    throw error;
  }
  try {
    removeSupersededWalkthroughWorktrees(store, pr.repo, pr.number, localPath(path), env, cwd);
  } catch (error) {
    // The Walkthrough is open; the next Refresh tries the older worktrees again.
    process.stderr.write(`cph: removing earlier Walkthrough worktrees of ${outsidePrKey(pr.repo, pr.number)} failed: ${messageOf(error)}\n`);
  }
  return { launch };
}

/**
 * Which commit the Walkthrough's worktree is cut from, and how Orca makes it. The head commit is
 * what `walkthrough.started` records.
 */
function worktreePlan(orcaProject: Project, pr: OutsidePr, env: NodeJS.ProcessEnv): { extra: string[]; head: string } {
  const link = ['--pr', String(pr.number)];
  if (pr.fork) {
    // A fork's head is a stranger's code. The repo's setup hooks (`npm install`, `.env` symlinks)
    // would run it with the human's secrets, so the worktree is cut from the default branch with
    // setup skipped, and the skill makes its own throwaway checkout of the PR.
    return { extra: [...link, '--setup', 'skip'], head: forkHead(orcaProject, pr, env) };
  }
  // A same-repo PR's branch is the team's own, so the worktree starts at its current head, set up as usual.
  if (orcaProject.path === null) {
    throw new NotWalkable(`Orca gave no main worktree for ${orcaProject.repo} to fetch ${pr.headRef} into`);
  }
  const remote = `refs/remotes/origin/${pr.headRef}`;
  const git = { cwd: localPath(orcaProject.path), env, timeoutMs: 120_000 };
  runCommand('git', ['fetch', 'origin', `+refs/heads/${pr.headRef}:${remote}`], git);
  const head = runCommand('git', ['rev-parse', '--verify', `${remote}^{commit}`], git).stdout.trim();
  return { extra: [...link, '--base-branch', `origin/${pr.headRef}`, '--setup', 'run'], head };
}

/**
 * A fork PR's head as GitHub's `refs/pull/N/head` names it now, asked of the remote without
 * fetching a stranger's commits; the search's (possibly cached) head when the remote can't say.
 */
function forkHead(orcaProject: Project, pr: OutsidePr, env: NodeJS.ProcessEnv): string {
  if (orcaProject.path === null) return pr.head;
  const listed = tryRunCommand('git', ['ls-remote', 'origin', `refs/pull/${pr.number}/head`], {
    cwd: localPath(orcaProject.path),
    env,
    timeoutMs: 60_000,
  });
  const sha = listed?.stdout.trim().split(/\s+/)[0] ?? '';
  return /^[0-9a-f]{40}$/.test(sha) ? sha : pr.head;
}

/**
 * At most one Walkthrough per Outside PR: while one is open, or its launch still waits for its
 * tab, a second is refused. A record that has waited too long is taken out, so Review can't stay
 * stuck behind it.
 */
function refuseSecondWalkthrough(store: EventStore, pr: OutsidePr): void {
  const key = outsidePrKey(pr.repo, pr.number);
  const open = project(store.readEvents()).walkthroughs.find(
    (walkthrough) => walkthrough.open && walkthrough.repo === pr.repo && walkthrough.pr === pr.number,
  );
  if (open !== undefined) {
    throw new NotWalkable(`a Walkthrough of ${key} is already open (${open.worktree ?? open.id})`);
  }
  for (const record of waitingRecords(store)) {
    if (record.project.repo !== pr.repo || record.pr !== pr.number) continue;
    if (stillWaiting(record)) {
      throw new NotWalkable(`a Walkthrough of ${key} is already waiting for its tab (${record.key})`);
    }
    deletePendingLaunch(store, record.key);
  }
}

function waitingRecords(store: EventStore): PendingWalkthrough[] {
  return pendingKeys(store).flatMap((key) => {
    try {
      const record = readPendingLaunch(store, key);
      return record !== null && isWalkthroughRecord(record) ? [record] : [];
    } catch {
      // A broken record is someone else's to report.
      return [];
    }
  });
}

/** Turns a refusal into the page's own mistake. */
export function isWalkthroughRefusal(error: unknown): boolean {
  return error instanceof NotWalkable || error instanceof NotPlannable;
}
