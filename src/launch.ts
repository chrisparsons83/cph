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
import { project } from './projection.js';
import { isUnscored, pickTier, scoreFromLabels, type Size, type TicketScore } from './router.js';
import { EventStore, type StoredEvent } from './store.js';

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
  /** The note an escalating human left; it is logged and added to this Attempt's prompt. */
  escalationNote?: string | null;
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
  /** The Router's own pick from the rule table. */
  pick: Tier;
  /** The Tier a launch defaults to without an Override: the carried Tier, or else the Router's pick (the Starting Tier). */
  defaultTier: Tier;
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
  return launchPreviewed(request, previewLaunch(request, options, config), options, config);
}

/**
 * Launches a preview that was already worked out, so a caller can check the launch is possible
 * before it writes anything else (as Escalation does before it ends the Attempt).
 */
export function launchPreviewed(
  request: LaunchRequest,
  preview: LaunchPreview,
  options: LaunchOptions,
  config: Config = configFromEnv(options.env),
): LaunchResult {
  const store = new EventStore({ env: options.env });
  const { issue, score, pick, chosen } = preview;

  if (options.writeBackLabels === true) {
    writeBackScore(request, issue.labels, options);
  }

  const key = pendingLaunchKey(request.repo, request.issue);
  const escalationNote = normalizeNote(request.escalationNote);
  const prompt = promptFor(request.kind, request.issue, escalationNote);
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
    escalationNote,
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
  const defaultTier = carriedTier(new EventStore({ env: options.env }).readEvents(), config, request) ?? pick;
  return { issue, score, pick, defaultTier, chosen: chooseRoute(config, request, defaultTier, score) };
}

/**
 * The Tier a Ticket's next launch starts on when its latest Attempt was abandoned with Blame =
 * spec: the spec gets fixed, so the same Tier is tried again. Null when there is nothing to carry.
 */
function carriedTier(
  events: readonly StoredEvent[],
  config: Config,
  request: LaunchRequest,
): Tier | null {
  const attempts = project(events).attempts.filter(
    (attempt) => attempt.repo === request.repo && attempt.issue === request.issue,
  );
  const last = attempts.at(-1);
  if (last === undefined || last.endReason !== 'abandoned' || last.blame !== 'spec' || last.tier === null) {
    return null;
  }
  return config.ladder.find((tier) => tier.name === last.tier) ?? null;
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

/**
 * The skill command the session starts on, which is also the prompt Orca passes to the wrapper.
 * An escalation note follows the command, so the next Attempt's prompt carries it.
 */
export function promptFor(kind: BuildKind, issue: number, escalationNote: string | null = null): string {
  const command = kind === 'implement' ? `/implement ${issue}` : `/diagnosing-bugs ${issue}`;
  if (escalationNote === null) {
    return command;
  }
  return `${command}\n\nEscalated from the previous Attempt. Note from the human: ${escalationNote}`;
}

/** A blank note is no note at all. */
export function normalizeNote(note: string | null | undefined): string | null {
  const trimmed = note?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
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
  defaultTier: Tier,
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
  if (request.escalation != null) {
    // An Escalation is the human's own move up the Ladder, not an Override of the Router's pick.
    const tier = tierByName(config, request.escalation.toTier);
    return { route: routeChoice(tier), tier: tier.name, tags: tags([]), override: false };
  }
  return { route: routeChoice(defaultTier), tier: defaultTier.name, tags: tags([]), override: false };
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

