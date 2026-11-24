import { CphError } from './errors.js';
import { runCommand, tryRunCommand } from './exec.js';
import { orcaCommand, readIssue, type IssueSpec } from './orca.js';
import { configFromEnv, routeChoice, tierByName, type Config, type RouteChoice, type Tier } from './config.js';
import {
  writePendingLaunch,
  pendingLaunchKey,
  deletePendingLaunch,
  type BuildKind,
  type PendingLaunch,
} from './pending.js';
import { isUnscored, pickTier, scoreFromLabels, type Size, type TicketScore } from './router.js';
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
  /**
   * The project's Orca repo, for a launch made outside the project's own checkout (the page).
   * Orca is then told which repo to create the worktree in, and to show it.
   */
  orcaRepoId?: string;
  /** Write a Size or Verifiable value given for a missing label back to the issue as a label. */
  writeBackLabels?: boolean;
}

/** What the Router makes of an issue, and what a launch would run, without launching. */
export interface LaunchPreview {
  issue: IssueSpec;
  score: TicketScore;
  pick: Tier;
  chosen: ChosenRoute;
}

interface ChosenRoute {
  route: RouteChoice;
  tier: string | null;
  tags: string[];
  override: boolean;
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
  const config = configFromEnv(options.env);
  const store = new EventStore({ env: options.env });
  const { issue, score, pick, chosen } = previewLaunch(request, options, config);

  if (options.writeBackLabels === true) {
    writeBackScore(request, issue.labels, options);
  }

  const key = pendingLaunchKey(request.repo, request.issue);
  const prompt = promptFor(request.kind, request.issue);
  const launch = writePendingLaunch<PendingLaunch>(store, {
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

  const where = options.orcaRepoId === undefined ? [] : ['--repo', `id:${options.orcaRepoId}`, '--activate'];
  try {
    runCommand(
      orcaCommand(options.env),
      [
        'worktree',
        'create',
        ...where,
        // An Attempt is independent work for its own Ticket, so it is a top-level worktree.
        '--no-parent',
        '--name',
        worktreeName(request.kind, request.issue),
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

/** Reads the issue and works out the Router's pick and the Route a launch would run. */
export function previewLaunch(
  request: LaunchRequest,
  options: LaunchOptions,
  config: Config,
): LaunchPreview {
  if (request.tier != null && request.route != null) {
    throw new CphError('give either --tier or --route, not both');
  }
  const issue = readIssue(request.repo, request.issue, options.env, options.cwd);
  const score = mergeScore(issue.labels, request);
  const pick = pickTier(config, score);
  return { issue, score, pick, chosen: chooseRoute(config, request, pick, score) };
}

/** Which of Size and Verifiable the issue has no label for. */
export function missingScore(labels: readonly string[]): { size: boolean; verifiable: boolean } {
  const fromLabels = scoreFromLabels(labels);
  return { size: fromLabels.size === null, verifiable: fromLabels.verifiable === null };
}

/** Adds `size:*` and `verifiable:*` labels for values given where the issue had none. */
function writeBackScore(request: LaunchRequest, labels: readonly string[], options: LaunchOptions): void {
  const missing = missingScore(labels);
  const add: string[] = [];
  if (missing.size && request.size != null) {
    add.push(`size:${request.size.toLowerCase()}`);
  }
  if (missing.verifiable && request.verifiable != null) {
    add.push(`verifiable:${request.verifiable ? 'yes' : 'no'}`);
  }
  if (add.length === 0) {
    return;
  }
  // `--add-label` fails on a label the repo doesn't have yet, so make sure each exists. gh
  // refuses to create one that already exists, which is fine.
  const ghOptions = { cwd: options.cwd, env: options.env, timeoutMs: 60_000 };
  for (const label of add) {
    tryRunCommand('gh', ['label', 'create', label, '--repo', request.repo], ghOptions);
  }
  runCommand(
    'gh',
    ['issue', 'edit', String(request.issue), '--repo', request.repo, '--add-label', add.join(',')],
    ghOptions,
  );
}

/** The skill command the session starts on, which is also the prompt Orca passes to the wrapper. */
export function promptFor(kind: BuildKind, issue: number): string {
  return kind === 'implement' ? `/implement ${issue}` : `/diagnosing-bugs ${issue}`;
}

/** The name Orca gives the new worktree, which it requires on every create. */
export function worktreeName(kind: BuildKind, issue: number): string {
  return `${kind}-${issue}`;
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
): ChosenRoute {
  const unscored = isUnscored(score);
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

