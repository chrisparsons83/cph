import {
  configFromEnv,
  HARNESS_EFFORTS,
  routeChoice,
  tierByName,
  validateRouteChoice,
  type Effort,
  type Harness,
  type RouteChoice,
} from './config.js';
import { CphError, messageOf } from './errors.js';
import { missingScore, NotLaunchable, planAndLaunch, previewLaunch } from './launch.js';
import type { HeadroomNote } from './quota.js';
import { isRepoSlug, listProjects, type Project } from './orca.js';
import type { GithubCache } from './github-cache.js';
import { NotResumable, planAndLaunchResume } from './resume.js';
import { NotReviewable, planAndLaunchReview, previewReview } from './review.js';
import { BUILD_KINDS, DIAGNOSE_NOT_A_BUILD_KIND, type BuildKind, type PlanningKind, type ResumableFamily } from './pending.js';
import { NotPlannable, PLANNING_BUTTONS, planAndLaunchPlanning, type PlanningButton, type PlanningRequest } from './planning.js';
import { isUnscored, type ScoreSource, type Size } from './router.js';

/** A request the API can't answer as asked, reported as a 400. */
export class BadRequest extends CphError {}

export interface Context {
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** What this server has read from GitHub; cph's own writes expire what they change. */
  cache: GithubCache;
}

/** What the page shows before a Build launch: the Tier it starts on and the choices for an Override. */
export interface LaunchPick {
  score: { size: Size | null; verifiable: boolean | null; source: ScoreSource; unscored: boolean };
  /** Which inputs the issue has no label for, so the page asks for them. */
  missing: { size: boolean; verifiable: boolean };
  /** The Tier a launch with no Override runs: the carried Tier after a spec abandon, else the Router's pick. */
  defaultTier: { name: string; route: RouteChoice };
  ladder: Array<{ name: string; route: RouteChoice }>;
  efforts: Record<Harness, readonly Effort[]>;
  /** 7d Headroom and the reset beside a non-Claude pick, with a hint when the config thresholds are met. */
  headroom: HeadroomNote | null;
}

/** What the page sends to start an Implement Attempt. */
export interface PageLaunchRequest {
  repo: string;
  issue: number;
  kind: BuildKind;
  size?: Size | null;
  verifiable?: boolean | null;
  tier?: string | null;
  route?: RouteChoice | null;
}

export interface PageLaunchResult {
  key: string;
  kind: BuildKind;
  tier: string | null;
  route: RouteChoice;
  tags: string[];
  prompt: string;
}

/** What the page shows before a Review launch: the Router's Review pick and the Ladder to Override from. */
export interface ReviewPick {
  attempt: string;
  score: LaunchPick['score'];
  pick: { name: string; route: RouteChoice };
  ladder: Array<{ name: string; route: RouteChoice }>;
}

/** What the page sends to start a Review of an Attempt. */
export interface PageReviewRequest {
  attempt: string;
  /** An Override Tier; null or absent runs the Router's pick. */
  tier?: string | null;
}

/** What the page gets back once a Review's tab has been asked for. */
export interface PageReviewResult {
  attempt: string;
  tier: string;
  route: RouteChoice;
  override: boolean;
  prompt: string;
}

/** What the page sends to Resume an Attempt or a Review in its own conversation. */
export interface PageResumeRequest {
  family: ResumableFamily;
  /** The Attempt's or Review's ID. */
  id: string;
}

/** What the page gets back once a Resume's tab has been asked for. */
export type PageResumeResult = PageResumeRequest;

/** What the page sends when a Planning button is pressed. */
export type PagePlanningRequest = PlanningRequest;

/** What the page gets back once a Planning session's terminal has been asked for. */
export interface PagePlanningResult {
  kind: PlanningKind;
  repo: string;
  issue: number | null;
  route: RouteChoice;
  prompt: string;
}

const SIZES: Record<string, Size> = { s: 'S', m: 'M', l: 'L' };

/** `GET /api/pick?repo=&issue=[&size=s|m|l][&verifiable=yes|no]` */
export function readPick(url: URL, context: Context): LaunchPick {
  const query = url.searchParams;
  const repo = parseRepo(query.get('repo'));
  const issue = parseIssue(query.get('issue'));
  const size = parseSize(query.get('size'));
  const verifiableText = query.get('verifiable');
  let verifiable: boolean | null = null;
  if (verifiableText !== null && verifiableText !== '') {
    if (verifiableText !== 'yes' && verifiableText !== 'no') {
      throw new BadRequest('verifiable must be yes or no');
    }
    verifiable = verifiableText === 'yes';
  }

  const config = configFromEnv(context.env);
  const preview = previewLaunch({ kind: 'implement', repo, issue, size, verifiable }, context, config);
  const { score, defaultTier } = preview;
  return {
    score: { ...score, unscored: isUnscored(score) },
    missing: missingScore(preview.issue.labels),
    defaultTier: { name: defaultTier.name, route: routeChoice(defaultTier) },
    ladder: config.ladder.map((tier) => ({ name: tier.name, route: routeChoice(tier) })),
    efforts: HARNESS_EFFORTS,
    headroom: preview.headroom,
  };
}

/**
 * `POST /api/launch`: starts a Build Attempt through the launch planner, in the project's Orca
 * repo, writing any score entered for a missing label back to the issue.
 */
export function launchFromPage(body: unknown, context: Context): PageLaunchResult {
  const request = parseLaunchBody(body, context);
  const options = { ...context, orcaProject: () => orcaProjectFor(context, request.repo), writeBackLabels: true };

  let launched: ReturnType<typeof planAndLaunch>;
  try {
    launched = refusalsAsBadRequest(() => planAndLaunch(request, options));
  } finally {
    // A score entered on the page was written onto the issue as labels, even if the launch then failed.
    if (request.size != null || request.verifiable != null) {
      context.cache.expireTicket(request.repo, request.issue);
    }
  }
  const { launch } = launched;
  return {
    key: launch.key,
    kind: launch.kind,
    tier: launch.tier,
    route: launch.route,
    tags: launch.tags,
    prompt: launch.prompt,
  };
}

/** `GET /api/review-pick?attempt=<id>` */
export function readReviewPick(url: URL, context: Context): ReviewPick {
  const attempt = url.searchParams.get('attempt');
  if (attempt === null || attempt === '') {
    throw new BadRequest('attempt must name an Attempt');
  }
  const config = configFromEnv(context.env);
  const { score, pick } = refusalsAsBadRequest(() => previewReview(attempt, context, config));
  return {
    attempt,
    score: { ...score, unscored: isUnscored(score) },
    pick: { name: pick.name, route: routeChoice(pick) },
    ladder: config.ladder.map((tier) => ({ name: tier.name, route: routeChoice(tier) })),
  };
}

/** `POST /api/review`: starts a Review of a done Attempt through the launch planner's Review path. */
export function launchReviewFromPage(body: unknown, context: Context): PageReviewResult {
  const value = objectBody(body, 'the Review launch');
  const attempt = value['attempt'];
  if (typeof attempt !== 'string' || attempt === '') {
    throw new BadRequest('attempt must name an Attempt');
  }
  const tier = value['tier'];
  if (tier != null && typeof tier !== 'string') {
    throw new BadRequest('tier must be a Tier name');
  }

  const { launch } = refusalsAsBadRequest(() => planAndLaunchReview({ attempt, tier: tier ?? null }, context));
  return {
    attempt: launch.attempt,
    tier: launch.tier,
    route: launch.route,
    override: launch.override,
    prompt: launch.prompt,
  };
}

/** `POST /api/resume`: opens an Attempt's or a Review's own conversation again, in a new tab in its worktree. */
export function resumeFromPage(body: unknown, context: Context): PageResumeResult {
  const { family, id } = objectBody(body, 'the Resume');
  if (family !== 'attempt' && family !== 'review') {
    throw new BadRequest('family must be attempt or review');
  }
  if (typeof id !== 'string' || id === '') {
    throw new BadRequest('id must name an Attempt or a Review');
  }
  refusalsAsBadRequest(() => planAndLaunchResume({ family, id }, context));
  return { family, id };
}

/** `POST /api/planning`: starts a Planning session on the fixed Planning Route. */
export function launchPlanningFromPage(body: unknown, context: Context): PagePlanningResult {
  const value = objectBody(body, 'the Planning launch');
  const button = value['button'];
  if (typeof button !== 'string' || !(PLANNING_BUTTONS as readonly string[]).includes(button)) {
    throw new BadRequest(`button must be one of ${PLANNING_BUTTONS.join(', ')}`);
  }
  const optionalIssue = (field: string): number | null =>
    value[field] == null ? null : parseIssue(typeof value[field] === 'number' ? String(value[field]) : null);
  const request: PlanningRequest = {
    button: button as PlanningButton,
    repo: parseRepo(value['repo']),
    issue: optionalIssue('issue'),
    map: optionalIssue('map'),
  };

  let launch;
  try {
    ({ launch } = planAndLaunchPlanning(request, context));
  } catch (error) {
    if (error instanceof NotPlannable) {
      throw new BadRequest(error.message);
    }
    throw error;
  }
  return { kind: launch.kind, repo: launch.project.repo, issue: launch.issue, route: launch.route, prompt: launch.prompt };
}

/** The repo as Orca lists it, which a page launch creates its worktree in. */
export function orcaProjectFor(context: Context, repo: string): Project {
  const project = listProjects(context.env, context.cwd).find((candidate) => candidate.repo === repo);
  if (project === undefined) {
    throw new BadRequest(`${repo} is not one of Orca's repos`);
  }
  return project;
}

/** A launch, Review or Resume refused by the planner is the page's mistake, not a failure of Orca or gh. */
export function isRefusal(error: unknown): error is CphError {
  return (
    error instanceof BadRequest ||
    error instanceof NotReviewable ||
    error instanceof NotLaunchable ||
    error instanceof NotResumable
  );
}

function refusalsAsBadRequest<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (isRefusal(error)) {
      throw new BadRequest(error.message);
    }
    throw error;
  }
}

function parseLaunchBody(body: unknown, context: Context): PageLaunchRequest {
  const value = objectBody(body, 'the launch');

  const kind = value['kind'];
  if (kind === 'diagnose') {
    throw new BadRequest(DIAGNOSE_NOT_A_BUILD_KIND);
  }
  if (typeof kind !== 'string' || !(BUILD_KINDS as readonly string[]).includes(kind)) {
    throw new BadRequest(`kind must be one of ${BUILD_KINDS.join(', ')}`);
  }

  const size = value['size'] == null ? null : parseSize(String(value['size']));
  const verifiable = value['verifiable'];
  if (verifiable != null && typeof verifiable !== 'boolean') {
    throw new BadRequest('verifiable must be true, false or null');
  }

  const tier = value['tier'];
  const route = value['route'];
  if (tier != null && route != null) {
    throw new BadRequest('choose a Tier or an Off-Ladder Route, not both');
  }
  if (tier != null) {
    if (typeof tier !== 'string') {
      throw new BadRequest('tier must be a Tier name');
    }
    asBadRequest(() => tierByName(configFromEnv(context.env), tier));
  }

  return {
    repo: parseRepo(value['repo']),
    issue: parseIssue(typeof value['issue'] === 'number' ? String(value['issue']) : null),
    kind: kind as BuildKind,
    size,
    verifiable: verifiable ?? null,
    tier: tier ?? null,
    route: route == null ? null : asBadRequest(() => validateRouteChoice(route, 'route')),
  };
}

/** A POSTed body, which must be a JSON object; `what` names it in the 400. */
export function objectBody(body: unknown, what: string): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequest(`${what} must be a JSON object`);
  }
  return body as Record<string, unknown>;
}

export function parseRepo(value: unknown): string {
  if (typeof value !== 'string' || !isRepoSlug(value)) {
    throw new BadRequest('repo must be a GitHub owner/repo');
  }
  return value;
}

export function parseIssue(value: string | null): number {
  if (value === null || !/^\d+$/.test(value) || Number(value) < 1) {
    throw new BadRequest('issue must be a positive number');
  }
  return Number(value);
}

function parseSize(value: string | null): Size | null {
  if (value === null || value === '') {
    return null;
  }
  const size = SIZES[value.toLowerCase()];
  if (size === undefined) {
    throw new BadRequest('size must be s, m or l');
  }
  return size;
}

function asBadRequest<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    throw new BadRequest(messageOf(error));
  }
}
