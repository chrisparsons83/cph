import { canonical, normalizeNote } from './attempt.js';
import { CphError } from './errors.js';
import { runCommand } from './exec.js';
import { isWorktreeRoot, requireFirstCommit, trackedChanges } from './git.js';
import { editScoreLabels } from './issues.js';
import { orcaCommand, readIssue, type IssueSpec, type Project } from './orca.js';
import { configFromEnv, routeChoice, tierByName, type Config, type RouteChoice, type Tier } from './config.js';
import {
  claimPendingLaunch,
  pendingAttemptKey,
  pendingLaunchKey,
  launchIsWaiting,
  deletePendingLaunch,
  ownsTicketWorktree,
  pendingKeys,
  readPendingLaunch,
  stillWaiting,
  isBuildRecord,
  isPlanningRecord,
  type BuildKind,
  type PendingLaunch,
  type PendingRecord,
} from './pending.js';
import { carriedTierName, project } from './projection.js';
import { headroomNote, readSamples, spendsClaudeQuota, type HeadroomNote } from './quota.js';
import {
  isUnscored,
  pickTier,
  scoreFromLabels,
  sizeLabel,
  verifiableLabel,
  type Size,
  type TicketScore,
} from './router.js';
import { EventStore } from './store.js';

/** A launch the planner refuses because of the state the Ticket's worktree is in. */
export class NotLaunchable extends CphError {}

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
   * Finds the project's Orca repo, for a launch made outside the project's own checkout (the page).
   * Orca is then told which repo to create the worktree in, and to show it. Called only once the
   * launch isn't refused as already underway, so that refusal never calls Orca.
   */
  orcaProject?: () => Pick<Project, 'id' | 'path'>;
  /** Write a Size or Verifiable value given for a missing label back to the issue as a label. */
  writeBackLabels?: boolean;
  /** Called with the preview before anything is written or launched, so a caller can show it first. */
  onPreview?: (preview: LaunchPreview) => void;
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
  /** 7d Headroom beside a Flash-high pick; see `headroomFor`. */
  headroom: HeadroomNote | null;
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
 * prompt, writes a pending-launch record, then asks Orca to create the worktree, or to open a
 * tab in the one the Ticket's grill or diagnosis left. The wrapper only routes a launch when that record is
 * waiting for it.
 */
export function planAndLaunch(request: LaunchRequest, options: LaunchOptions): LaunchResult {
  const config = configFromEnv(options.env);
  const store = new EventStore({ env: options.env });
  const preview = previewLaunch(request, options, config);
  options.onPreview?.(preview);
  const { issue, score, pick, chosen } = preview;
  refuseLaunchWhileWorkUnderway(request, store);
  // Looked up for a reused worktree too, so a repo Orca doesn't list is refused before anything is written.
  const orcaProject = options.orcaProject?.();
  const worktree = handoffWorktree(request, store, options.env);
  const worktreeKey = worktree === null ? null : canonical(worktree);
  const key = worktreeKey === null ? pendingLaunchKey(request.repo, request.issue) : pendingAttemptKey(worktreeKey);
  if (worktree === null) {
    // Outside the project's checkout, its main worktree is the one Orca names; inside, it is here.
    // A Project Orca gives no path for has nothing to read, rather than this process's checkout.
    const mainWorktree = orcaProject === undefined ? options.cwd : orcaProject.path;
    requireFirstCommit(request.repo, mainWorktree, options.env, NotLaunchable);
  }
  // A second tab in the same worktree would find no record of its own and run unrouted.
  if (worktreeKey !== null && launchIsWaiting(store, worktreeKey)) {
    throw new NotLaunchable(`cannot implement #${request.issue}: a launch is already waiting for its tab in ${worktree}`);
  }

  const escalationNote = normalizeNote(request.escalationNote);
  const prompt = promptFor(request.issue, escalationNote);
  const launch = claimPendingLaunch<PendingLaunch>(store, {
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
    worktree,
  });
  // Another process planned this launch since the check above.
  if (launch === null) {
    throw new NotLaunchable(`cannot implement #${request.issue}: a launch is already waiting for its tab (${key})`);
  }

  try {
    if (options.writeBackLabels === true) {
      writeBackScore(request, issue.labels, options);
    }
    runCommand(
      orcaCommand(options.env),
      worktree === null
        ? worktreeCreateArgs(request, chosen.route, prompt, orcaProject?.id)
        : agentLaunchArgs(chosen.route, worktree, prompt),
      { cwd: options.cwd, env: options.env, timeoutMs: 120_000 },
    );
  } catch (error) {
    // Neither a worktree nor a tab will come to pick the record up, so don't strand it.
    deletePendingLaunch(store, key);
    throw error;
  }

  return { launch };
}

/**
 * Refuses a launch for a Ticket that is already being worked. An Escalation skips only the
 * in-flight check, and only for the Attempt it escalates.
 */
function refuseLaunchWhileWorkUnderway(request: LaunchRequest, store: EventStore): void {
  // Read before the event log: the wrapper appends a start and then deletes its record, so reading
  // in this order always sees at least one of the two.
  const waitingLaunches = waitingRecords(store);
  const projection = project(store.readEvents());
  const attempts = projection.attempts.filter(
    (attempt) => attempt.repo === request.repo && attempt.issue === request.issue,
  );
  const attemptIds = new Set(attempts.map((attempt) => attempt.id));
  const reviews = projection.reviews.filter((review) => attemptIds.has(review.attempt));
  const escalating = request.escalation == null ? null : (request.prevAttempt ?? null);
  const inFlight = attempts.find((attempt) => attempt.open && attempt.id !== escalating);
  if (inFlight !== undefined) {
    throw new NotLaunchable(
      `cannot implement #${request.issue}: Attempt ${inFlight.id} is still in flight; Resume it or end it first`,
    );
  }
  const review = reviews.find((candidate) => candidate.open);
  if (review !== undefined) {
    throw new NotLaunchable(
      `cannot implement #${request.issue}: Review ${review.id} is still in flight; end it first`,
    );
  }
  const ticket: TicketRecords = {
    repo: request.repo,
    issue: request.issue,
    attemptIds,
    reviewIds: new Set(reviews.map((candidate) => candidate.id)),
  };
  const waiting = waitingLaunches.find((record) => isTicketLaunch(record, ticket));
  if (waiting !== undefined) {
    throw new NotLaunchable(
      `cannot implement #${request.issue}: a launch (${waiting.kind}) is already waiting for its tab (${waiting.key})`,
    );
  }
}

/**
 * Every launch still waiting for its tab. A stranded record is left in place: it may be another
 * Ticket's, which a slow tab can still pick up.
 */
function waitingRecords(store: EventStore): PendingRecord[] {
  return pendingKeys(store).flatMap((key) => {
    const record = readPendingLaunch(store, key);
    return record !== null && stillWaiting(record) ? [record] : [];
  });
}

/** What a waiting launch can name to be about one Ticket. */
interface TicketRecords {
  repo: string;
  issue: number;
  attemptIds: ReadonlySet<string>;
  reviewIds: ReadonlySet<string>;
}

/** Whether the record launches work on this Ticket, whatever its kind and key. */
function isTicketLaunch(record: PendingRecord, { repo, issue, attemptIds, reviewIds }: TicketRecords): boolean {
  if (isBuildRecord(record) || isPlanningRecord(record)) {
    return record.project.repo === repo && record.issue === issue;
  }
  if (record.kind === 'review') {
    return (
      attemptIds.has(record.attempt) ||
      (record.project.repo === repo && record.issue === issue)
    );
  }
  if (record.kind === 'resume') {
    return record.family === 'attempt' ? attemptIds.has(record.record) : reviewIds.has(record.record);
  }
  return false;
}

/**
 * The worktree an Attempt starts in instead of a new one: that of the Ticket's latest grill or
 * diagnose session, while it still exists, even if that session is still open (the Attempt ends it
 * when it starts). Null when there is none. Throws `NotLaunchable` over uncommitted tracked
 * changes at the session's handoff, so that handoff is always a commit.
 */
function handoffWorktree(request: LaunchRequest, store: EventStore, env: NodeJS.ProcessEnv): string | null {
  const projection = project(store.readEvents());
  const handoffSession = projection.sessions
    .filter((session) => ownsTicketWorktree(session.kind) && session.repo === request.repo && session.issue === request.issue)
    .at(-1);
  const worktree = handoffSession?.worktree ?? null;
  if (worktree === null || !isWorktreeRoot(worktree, env)) {
    return null;
  }
  // Only the session's handoff must be a commit. A later Attempt starts on whatever the one
  // before it left, so the same check would refuse an Escalation that means to carry that work on.
  const reusedPath = canonical(worktree);
  const first = !projection.attempts.some(
    (attempt) => attempt.worktree !== null && canonical(attempt.worktree) === reusedPath,
  );
  const changes = first ? trackedChanges(worktree, env) : [];
  if (changes.length > 0) {
    throw new NotLaunchable(
      `cannot implement #${request.issue} in ${worktree}: it has uncommitted changes to tracked files ` +
        `(${changes.join(', ')}); commit or discard them first`,
    );
  }
  return worktree;
}

function worktreeCreateArgs(
  request: LaunchRequest,
  route: RouteChoice,
  prompt: string,
  orcaRepoId: string | undefined,
): string[] {
  const where = orcaRepoId === undefined ? [] : ['--repo', `id:${orcaRepoId}`, '--activate'];
  return [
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
    orcaAgentFor(route),
    '--prompt',
    prompt,
  ];
}

/** Opens a new agent tab in an existing worktree, as an Attempt or a Review starts, or is Resumed, there. */
export function agentLaunchArgs(route: RouteChoice, worktree: string, prompt: string | null): string[] {
  return [
    'agent',
    'launch',
    '--agent',
    orcaAgentFor(route),
    '--worktree',
    `path:${worktree}`,
    // The wrapper only routes a Harness started in a terminal, so never let it open as a chat.
    '--surface',
    'terminal',
    ...(prompt === null ? [] : ['--prompt', prompt]),
    '--focus',
  ];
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
  const store = new EventStore({ env: options.env });
  const carried = carriedTierName(project(store.readEvents()), request);
  const defaultTier = config.ladder.find((tier) => tier.name === carried) ?? pick;
  const chosen = chooseRoute(config, request, defaultTier, score);
  return { issue, score, pick, defaultTier, chosen, headroom: headroomFor(routeChoice(pick), chosen.route, config, store) };
}

/**
 * 7d Headroom and the reset, when the Router picked a Tier that doesn't spend Claude quota
 * (Flash-high) and the launch would run it: the quota is going to waste unless a Claude Tier runs
 * instead. Null when either the pick or the chosen Route (a carried Tier or an Override) is a
 * Claude one, or while no 7d quota has been sampled.
 */
function headroomFor(pick: RouteChoice, chosen: RouteChoice, config: Config, store: EventStore): HeadroomNote | null {
  if (spendsClaudeQuota(pick.harness) || spendsClaudeQuota(chosen.harness)) {
    return null;
  }
  return headroomNote(readSamples(store), config.headroom, new Date());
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
    add.push(sizeLabel(request.size));
  }
  if (missing.verifiable && request.verifiable != null) {
    add.push(verifiableLabel(request.verifiable));
  }
  editScoreLabels(request.repo, request.issue, { add }, options.env, options.cwd);
}

/**
 * The skill command the session starts on, which is also the prompt Orca passes to the wrapper.
 * An escalation note follows the command, so the next Attempt's prompt carries it.
 */
export function promptFor(issue: number, escalationNote: string | null = null): string {
  const command = `/implement ${issue}`;
  if (escalationNote === null) {
    return command;
  }
  return `${command}\n\nEscalated from the previous Attempt. Note from the human: ${escalationNote}`;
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
