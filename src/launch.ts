import { CphError } from './errors.js';
import { runCommand } from './exec.js';
import { readIssue } from './orca.js';
import {
  loadConfig,
  tierByName,
  type Config,
  type RouteChoice,
  type Tier,
} from './config.js';
import {
  writePendingLaunch,
  pendingLaunchKey,
  deletePendingLaunch,
  type BuildKind,
  type PendingLaunch,
} from './pending.js';
import { pickTier, scoreFromLabels, type Size, type TicketScore } from './router.js';
import { EventStore } from './store.js';

export interface LaunchRequest {
  kind: BuildKind;
  repo: string;
  issue: number;
  /** Values given by flag or on the page; they take precedence over the issue's labels. */
  size?: Size | null;
  verifiable?: boolean | null;
  /** An Override Tier from the Ladder. */
  tier?: string | null;
  /** A Route named directly, which always logs as Off-Ladder. */
  route?: RouteChoice | null;
  note?: string | null;
  prevAttempt?: string | null;
  escalation?: { fromTier: string; toTier: string } | null;
}

export interface LaunchOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export interface LaunchResult {
  launch: PendingLaunch;
}

/**
 * The one path every routed launch starts through: works out the Route and the skill-command
 * prompt, writes a pending-launch record, then asks Orca to create the worktree. The wrapper
 * only routes a launch when that record is waiting for it.
 */
export function planAndLaunch(request: LaunchRequest, options: LaunchOptions): LaunchResult {
  if (request.tier != null && request.route != null) {
    throw new CphError('give either --tier or --route, not both');
  }

  const config = loadConfig(options.env['CPH_CONFIG']);
  const store = new EventStore({ env: options.env });
  const issue = readIssue(request.repo, request.issue, options.env, options.cwd);
  const score = mergeScore(issue.labels, request);
  const pick = pickTier(config, score);
  const chosen = chooseRoute(config, request, pick, score);

  const key = pendingLaunchKey(request.repo, request.issue);
  const prompt = promptFor(request.kind, request.issue);
  const launch = writePendingLaunch(store, {
    key,
    kind: request.kind,
    project: { repo: request.repo },
    issue: request.issue,
    spec: {
      title: issue.title,
      bodySha256: store.putBlob(issue.body),
      issueUpdatedAt: issue.updatedAt,
    },
    route: chosen.route,
    tier: chosen.tier,
    ladderVersion: config.version,
    router: {
      size: score.size,
      verifiable: score.verifiable,
      source: score.source,
      pick: { tier: pick.name, route: routeChoice(pick) },
    },
    tags: chosen.tags,
    override: chosen.override,
    note: request.note ?? null,
    prevAttempt: request.prevAttempt ?? null,
    escalation: request.escalation ?? null,
    prompt,
  });

  try {
    runCommand(
      orcaCommand(options.env),
      [
        'worktree',
        'create',
        '--issue',
        String(request.issue),
        '--agent',
        orcaAgentFor(chosen.route),
        '--prompt',
        prompt,
      ],
      { cwd: options.cwd, env: options.env, timeoutMs: 120_000 },
    );
  } catch (error) {
    // A failed create leaves no worktree for the record to belong to, so don't strand it.
    deletePendingLaunch(store, key);
    throw error;
  }

  return { launch };
}

/** The skill command the session starts on, which is also the prompt Orca passes to the wrapper. */
export function promptFor(kind: BuildKind, issue: number): string {
  return kind === 'implement' ? `/implement ${issue}` : `/diagnosing-bugs ${issue}`;
}

/** `claude` or `dsh`, the value Orca's `worktree create --agent` takes. */
export function orcaAgentFor(route: RouteChoice): 'claude' | 'dsh' {
  return route.harness === 'claude-code' ? 'claude' : 'dsh';
}

function chooseRoute(
  config: Config,
  request: LaunchRequest,
  pick: Tier,
  score: TicketScore,
): { route: RouteChoice; tier: string | null; tags: string[]; override: boolean } {
  const unscored = score.size === null || score.verifiable === null;
  const tags = (base: string[]): string[] => (unscored ? [...base, 'unscored'] : base);

  if (request.route != null) {
    return { route: request.route, tier: null, tags: tags(['off-ladder']), override: true };
  }
  if (request.tier != null) {
    const tier = tierByName(config, request.tier);
    return { route: routeChoice(tier), tier: tier.name, tags: tags(['override']), override: true };
  }
  return { route: routeChoice(pick), tier: pick.name, tags: tags([]), override: false };
}

function mergeScore(labels: readonly string[], request: LaunchRequest): TicketScore {
  const fromLabels = scoreFromLabels(labels);
  const size = request.size ?? fromLabels.size;
  const verifiable = request.verifiable ?? fromLabels.verifiable;
  const flagged = request.size != null || request.verifiable != null;
  const source = flagged
    ? 'flag'
    : size !== null && verifiable !== null
      ? 'label'
      : 'default';
  return { size, verifiable, source };
}

function routeChoice(tier: Tier): RouteChoice {
  return { harness: tier.harness, model: tier.model, effort: tier.effort };
}

function orcaCommand(env: NodeJS.ProcessEnv): string {
  return env['ORCA_CLI_COMMAND']?.trim() || 'orca-ide';
}
