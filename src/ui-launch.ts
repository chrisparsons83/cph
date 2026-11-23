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
import { missingScore, planAndLaunch, previewLaunch } from './launch.js';
import { isRepoSlug, listProjects } from './orca.js';
import { BUILD_KINDS, type BuildKind } from './pending.js';
import { isUnscored, type ScoreSource, type Size } from './router.js';

/** A request the API can't answer as asked, reported as a 400. */
export class BadRequest extends CphError {}

interface Context {
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/** What the page shows before a Build launch: the Router's pick and the choices for an Override. */
export interface LaunchPick {
  score: { size: Size | null; verifiable: boolean | null; source: ScoreSource; unscored: boolean };
  /** Which inputs the issue has no label for, so the page asks for them. */
  missing: { size: boolean; verifiable: boolean };
  pick: { name: string; route: RouteChoice };
  ladder: Array<{ name: string; route: RouteChoice }>;
  efforts: Record<Harness, readonly Effort[]>;
}

/** What the page sends to start an Implement or Diagnose Attempt. */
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
  const { score, pick } = preview;
  return {
    score: { ...score, unscored: isUnscored(score) },
    missing: missingScore(preview.issue.labels),
    pick: { name: pick.name, route: routeChoice(pick) },
    ladder: config.ladder.map((tier) => ({ name: tier.name, route: routeChoice(tier) })),
    efforts: HARNESS_EFFORTS,
  };
}

/**
 * `POST /api/launch`: starts a Build Attempt through the launch planner, in the project's Orca
 * repo, writing any score entered for a missing label back to the issue.
 */
export function launchFromPage(body: unknown, context: Context): PageLaunchResult {
  const request = parseLaunchBody(body, context);
  const project = listProjects(context.env, context.cwd).find((candidate) => candidate.repo === request.repo);
  if (project === undefined) {
    throw new BadRequest(`${request.repo} is not one of Orca's repos`);
  }

  const { launch } = planAndLaunch(request, { ...context, orcaRepoId: project.id, writeBackLabels: true });
  return {
    key: launch.key,
    kind: launch.kind,
    tier: launch.tier,
    route: launch.route,
    tags: launch.tags,
    prompt: launch.prompt,
  };
}

function parseLaunchBody(body: unknown, context: Context): PageLaunchRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequest('the launch must be a JSON object');
  }
  const value = body as Record<string, unknown>;

  const kind = value['kind'];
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
    repo: parseRepo(typeof value['repo'] === 'string' ? value['repo'] : null),
    issue: parseIssue(typeof value['issue'] === 'number' ? String(value['issue']) : null),
    kind: kind as BuildKind,
    size,
    verifiable: verifiable ?? null,
    tier: tier ?? null,
    route: route == null ? null : asBadRequest(() => validateRouteChoice(route, 'route')),
  };
}

function parseRepo(value: string | null): string {
  if (value === null || !isRepoSlug(value)) {
    throw new BadRequest('repo must be a GitHub owner/repo');
  }
  return value;
}

function parseIssue(value: string | null): number {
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
