import type { RouteChoice } from './config.js';
import { messageOf } from './errors.js';
import { stringOrNull } from './json.js';
import { listProjects, localPath } from './orca.js';
import type { OutsidePr, OutsidePrGroup } from './outside-prs.js';
import { project } from './projection.js';
import { PrBatch } from './prs.js';
import { EventStore } from './store.js';
import { BadRequest, objectBody, parseRepo, type Context } from './ui-launch.js';
import { isWalkthroughRefusal, outsidePrKey, planAndLaunchWalkthrough, walkthroughsUnderway } from './walkthrough.js';
import { cleanUpWalkthroughWorktrees, NotRemovable, removeKeptWalkthroughWorktree } from './worktree-cleanup.js';

/** One row of the PRs page. */
export interface PrRow extends OutsidePr {
  /** A Walkthrough of it is open, or launched and waiting for its tab: Review is disabled. */
  reviewing: boolean;
}

/** A Walkthrough worktree a Refresh or a newer Walkthrough left in place, with why. */
export interface KeptWalkthroughWorktree {
  repo: string;
  pr: number;
  path: string;
  reason: string;
}

/** What the PRs page shows. */
export interface PrsPage {
  /** In page order: Needs review, then Waiting on author, then Drafts and bots. */
  prs: PrRow[];
  /** How many PRs in each group, for the nav's count and the group headings. */
  counts: Record<OutsidePrGroup, number>;
  /** How many PRs the search matched; more than `prs` holds when it was cut off. */
  total: number;
  /** When GitHub was last asked. */
  readAt: string;
  kept: KeptWalkthroughWorktree[];
}

/** `GET /api/prs`: every Outside PR across Orca's Projects, through the GitHub cache. */
export function prsForPage(context: Context): PrsPage {
  const { env, cwd, cache } = context;
  const store = new EventStore({ env });
  const projection = project(store.readEvents());
  // A Walkthrough that ended since the last read may have posted a review, so its row would be stale.
  const lastEnd = projection.walkthroughs.reduce<string | null>(
    (newest, walkthrough) => (walkthrough.ended !== null && (newest === null || walkthrough.ended.ts > newest) ? walkthrough.ended.ts : newest),
    null,
  );
  const repos = listProjects(env, cwd).map((candidate) => candidate.repo);
  const read = cache.outsidePrs(repos, env, cwd, lastEnd);
  const underway = walkthroughsUnderway(store, projection);
  const prs = read.prs.map((pr) => ({ ...pr, reviewing: underway.has(outsidePrKey(pr.repo, pr.number)) }));
  const counts: Record<OutsidePrGroup, number> = { 'needs-review': 0, waiting: 0, 'drafts-and-bots': 0 };
  for (const pr of prs) counts[pr.group] += 1;
  const kept = projection.worktrees.flatMap((worktree): KeptWalkthroughWorktree[] => {
    const reason = stringOrNull(worktree.kept?.['reason']);
    return worktree.pr === null || worktree.removed !== null || reason === null
      ? []
      : [{ repo: worktree.repo, pr: worktree.pr, path: worktree.path, reason }];
  });
  return { prs, counts, total: read.total, readAt: read.readAt, kept };
}

/**
 * `POST /api/prs/refresh`: asks GitHub again, and removes every Project's Walkthrough worktrees
 * whose PR has merged or closed. It never ends an open Walkthrough.
 */
export function refreshPrsFromPage(body: unknown, context: Context): PrsPage {
  objectBody(body, 'the refresh');
  const { env, cwd, cache } = context;
  cache.expireOutsidePrs();
  const store = new EventStore({ env });
  const prs = new PrBatch(env, cwd);
  for (const { repo } of listProjects(env, cwd)) {
    try {
      cleanUpWalkthroughWorktrees(store, repo, env, cwd, prs);
    } catch (error) {
      process.stderr.write(`cph: Walkthrough worktree cleanup for ${repo} failed: ${messageOf(error)}\n`);
    }
  }
  return prsForPage(context);
}

/** What the page's Review button sends. */
export interface PageWalkthroughRequest {
  repo: string;
  pr: number;
}

/** What the page gets back once the Walkthrough's terminal has been asked for. */
export interface PageWalkthroughResult {
  repo: string;
  pr: number;
  route: RouteChoice;
  prompt: string;
}

/** `POST /api/prs/review`: starts a Walkthrough of one Outside PR. */
export function walkthroughFromPage(body: unknown, context: Context): PageWalkthroughResult {
  const value = objectBody(body, 'the review');
  const repo = parseRepo(value['repo']);
  const pr = value['pr'];
  if (typeof pr !== 'number' || !Number.isInteger(pr) || pr <= 0) {
    throw new BadRequest('pr must be a PR number');
  }
  try {
    const { launch } = planAndLaunchWalkthrough({ repo, pr }, context);
    return { repo, pr, route: launch.route, prompt: launch.prompt };
  } catch (error) {
    throw isWalkthroughRefusal(error) ? new BadRequest(messageOf(error)) : error;
  }
}

/** What the page's Remove anyway sends, once confirmed: one kept Walkthrough worktree. */
export interface PageRemoveWalkthroughWorktreeRequest {
  repo: string;
  path: string;
}

/** `POST /api/prs/worktree/remove`: ends any Walkthrough open there and forces the worktree out. */
export function removeWalkthroughWorktreeFromPage(body: unknown, context: Context): { removed: true } {
  const value = objectBody(body, 'the removal');
  const repo = parseRepo(value['repo']);
  const path = value['path'];
  if (typeof path !== 'string' || path === '') {
    throw new BadRequest('path must name the kept worktree');
  }
  try {
    return removeKeptWalkthroughWorktree(new EventStore({ env: context.env }), repo, localPath(path), context.env, context.cwd);
  } catch (error) {
    throw error instanceof NotRemovable ? new BadRequest(error.message) : error;
  }
}
