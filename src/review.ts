import { canonical, endForReview } from './attempt.js';
import { configFromEnv, routeChoice, tierByName, type Config, type Tier } from './config.js';
import { CphError } from './errors.js';
import { runCommand } from './exec.js';
import { agentLaunchArgs } from './launch.js';
import { orcaCommand, readIssue } from './orca.js';
import {
  deletePendingLaunch,
  pendingAttemptKey,
  pendingReviewKey,
  readPendingLaunch,
  resumeIsWaiting,
  writePendingLaunch,
  type PendingReview,
} from './pending.js';
import { project, reviewBlocker, type ProjectedAttempt } from './projection.js';
import { isUnscored, pickReviewTier, scoreFromLabels, type TicketScore } from './router.js';
import { EventStore } from './store.js';

/** A Review asked for on an Attempt that doesn't exist or can't be reviewed now. */
export class NotReviewable extends CphError {}

/** A Review the launch planner is asked to start. */
export interface ReviewRequest {
  attempt: string;
  /** An Override Tier from the Ladder. */
  tier?: string | null;
}

/** Where the planner runs: the environment and folder Orca and gh are called from. */
export interface ReviewOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/** What the Router makes of a Review before it launches. */
export interface ReviewPreview {
  attempt: ProjectedAttempt & { repo: string; issue: number; worktree: string };
  score: TicketScore;
  pick: Tier;
}

/** Reads the Attempt's Ticket and picks the Review's Tier from the Review rule table. */
export function previewReview(attemptId: string, options: ReviewOptions, config: Config): ReviewPreview {
  const store = new EventStore({ env: options.env });
  const attempt = project(store.readEvents()).attempts.find((candidate) => candidate.id === attemptId);
  if (attempt === undefined) {
    throw new NotReviewable(`no Attempt ${attemptId}`);
  }
  const { repo, issue, worktree } = attempt;
  if (repo === null || issue === null || worktree === null) {
    throw new NotReviewable(`Attempt ${attemptId} names no Ticket or worktree`);
  }
  const score = scoreFromLabels(readIssue(repo, issue, options.env, options.cwd).labels);
  return { attempt: { ...attempt, repo, issue, worktree }, score, pick: pickReviewTier(config, score) };
}

/**
 * The launch planner's Review path: checks the Attempt is reviewable, works out the Route,
 * writes a pending launch marked as a Review, then asks Orca to open a new agent tab in the
 * Attempt's existing worktree. It never creates a worktree. An Attempt still in flight is ended
 * as done, `via: review`, once Orca has accepted the launch, so a failed one leaves it in flight.
 */
export function planAndLaunchReview(request: ReviewRequest, options: ReviewOptions): { launch: PendingReview } {
  const config = configFromEnv(options.env);
  const store = new EventStore({ env: options.env });
  const { attempt, score, pick } = previewReview(request.attempt, options, config);

  const blocker = reviewBlocker(attempt);
  if (blocker !== null) {
    throw new NotReviewable(`cannot review ${attempt.id}: ${blocker}`);
  }

  let tier = pick;
  if (request.tier != null) {
    try {
      tier = tierByName(config, request.tier);
    } catch (error) {
      throw new NotReviewable(error instanceof Error ? error.message : String(error));
    }
  }
  const override = tier.name !== pick.name;

  const key = pendingReviewKey(canonical(attempt.worktree));
  // Until the wrapper starts it, a launched Review is only this record, so it guards the one-Review rule.
  const waiting = readPendingLaunch(store, key);
  if (waiting !== null && waiting.kind === 'review') {
    throw new NotReviewable(`cannot review ${attempt.id}: a Review is already waiting for its tab in ${attempt.worktree}`);
  }
  // The wrapper reads a Resume's record before a Review's, and a Review's before an Attempt's, so a
  // tab that found two would consume the first and leave the other stranded.
  if (
    resumeIsWaiting(store, canonical(attempt.worktree)) ||
    readPendingLaunch(store, pendingAttemptKey(canonical(attempt.worktree))) !== null
  ) {
    throw new NotReviewable(`cannot review ${attempt.id}: a launch is already waiting for its tab in ${attempt.worktree}`);
  }
  const prompt = `/review ${attempt.issue}`;
  const launch = writePendingLaunch<PendingReview>(store, {
    key,
    kind: 'review',
    attempt: attempt.id,
    project: { repo: attempt.repo },
    issue: attempt.issue,
    worktree: attempt.worktree,
    route: routeChoice(tier),
    tier: tier.name,
    ladderVersion: config.version,
    router: {
      size: score.size,
      verifiable: score.verifiable,
      source: score.source,
      pick: { tier: pick.name, route: routeChoice(pick) },
    },
    tags: [...(override ? ['override'] : []), ...(isUnscored(score) ? ['unscored'] : [])],
    override,
    prompt,
  });

  try {
    runCommand(orcaCommand(options.env), agentLaunchArgs(launch.route, attempt.worktree, prompt), {
      cwd: options.cwd,
      env: options.env,
      timeoutMs: 120_000,
    });
  } catch (error) {
    // No tab means nothing will ever pick the record up, so don't strand it.
    deletePendingLaunch(store, key);
    throw error;
  }
  endForReview(store, attempt.id);

  return { launch };
}
