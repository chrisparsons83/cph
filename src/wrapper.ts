import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonical, endForReview, findEnd, NO_ANSWERS, recordEnd, type EndAnswers } from './attempt.js';
import { claudeConfigDir } from './claude-transcripts.js';
import { collectOne } from './collector.js';
import type { Harness, Route, RouteChoice } from './config.js';
import { dshLaunchArgs, writeDshPrefs } from './dsh.js';
import { escalate, escalationRefusal } from './escalate.js';
import { askEndMenu, HANGUP } from './end-menu.js';
import { CphError, messageOf } from './errors.js';
import type { LaunchOptions } from './launch.js';
import { spawnInherited } from './exec.js';
import { spawnCapped } from './memory-cap.js';
import { readHandoff, type HandoffCommit } from './commits.js';
import { readGitContext, readHead, type GitContext } from './git.js';
import { applyClaudeProfile, findRealBinary, readHarnessVersion } from './harness.js';
import { localPath, readWorktree, resolveRepo, type WorktreeInfo } from './orca.js';
import {
  deletePendingLaunch,
  isBuildRecord,
  isPlanningRecord,
  isRetroRecord,
  isWalkthroughRecord,
  ownsTicketWorktree,
  pendingAttemptKey,
  pendingLaunchKey,
  pendingReviewKey,
  pendingWorktreeKey,
  readPendingLaunch,
  type BuildKind,
  type PendingLaunch,
  type PendingRetro,
  type PendingReview,
  type PendingSession,
  type PendingWalkthrough,
  type PlanningKind,
} from './pending.js';
import { project } from './projection.js';
import { quotaAtStart, readSamples, spendsClaudeQuota, type QuotaAtStart } from './quota.js';
import { EventStore } from './store.js';

export interface WrapperOptions {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  selfPath?: string;
  /**
   * The Orca agent this entry point stands in for: `cph-claude` for `claude`, `cph-dsh`
   * for `dsh`. It only decides which binary Orca's launch would have run; the planned
   * Route decides which Harness actually launches.
   */
  harness?: Harness;
}

interface StartedEvent {
  type: 'attempt.started';
  attempt: string;
  ticket: { repo: string; issue: number; key: string };
  phase: 'build';
  kind: BuildKind;
  spec: { title: string; bodySha256: string; issueUpdatedAt: string };
  prompt: { sha256: string; escalationNote: string | null };
  /** In a reused worktree `sha` is the handoff commit, its HEAD at launch; else the merge-base. */
  base: { branch: string; sha: string };
  /** Only for a reused worktree: the commits its branch already held, none of them the Attempt's. */
  handoff?: HandoffCommit[];
  worktree: string;
  branch: string;
  launch: {
    via: 'orca-wrapper';
    orcaWorktreeId: string | null;
    /** Claude Code's own session ID; dsh-tui picks its own, so this is null there. */
    sessionId: string | null;
    /** Where a Claude Attempt's transcripts land; null when Claude Code didn't run. */
    claudeConfigDir: string | null;
  };
  route: Route;
  tier: string | null;
  ladderVersion: number;
  router: {
    size: PendingLaunch['router']['size'];
    verifiable: boolean | null;
    source: PendingLaunch['router']['source'];
    pick: { tier: string; route: Route };
  };
  tags: string[];
  overrideNote: string | null;
  prevAttempt: string | null;
  escalation: { fromTier: string; toTier: string } | null;
  /** The Claude quota used as the Attempt started (Headroom is what's left); null for a dsh Route or before any sample. */
  headroomAtStart: QuotaAtStart | null;
}

/** A Review starting in a done Attempt's worktree. It links to that Attempt and never to a new one. */
interface ReviewStartedEvent {
  type: 'review.started';
  review: string;
  /** The Attempt this Review reviews. */
  attempt: string;
  ticket: { repo: string; issue: number; key: string };
  worktree: string;
  branch: string;
  /** The branch's HEAD as the Review started: everything after it belongs to the Review. */
  head: string | null;
  prompt: { sha256: string };
  launch: StartedEvent['launch'];
  route: Route;
  tier: string;
  ladderVersion: number;
  router: StartedEvent['router'];
  tags: string[];
  override: boolean;
}

/** How a launch with no end menu ended: its Harness exited, or its tab closed. */
type MenulessEnd = 'exit' | 'sighup';

/**
 * A Review ends when its Harness exits or its tab closes; there is no end menu to answer. A Refresh
 * also ends it, `via: merged`, once its Attempt's PR merged, or `via: closed`, once its issue closed,
 * and Remove anyway on its worktree ends it `via: removed`. The projection keeps the first end.
 */
export interface ReviewEndedEvent {
  type: 'review.ended';
  review: string;
  via: MenulessEnd | 'merged' | 'closed' | 'removed';
  exitCode: number | null;
}

/**
 * A Planning session starting: a grilling, a diagnosis, a triage or a wayfinder session on the
 * fixed Planning Route. It is recorded for its usage only; it is never graded and is not an Attempt.
 */
type SessionStartedEvent = { type: 'session.started'; session: string; kind: PlanningKind } & SessionStart;

/** A Retro session starting, over one Retro candidate. It is recorded as a Planning session is. */
type RetroStartedEvent = { type: 'retro.started'; retro: string; attempt: string } & SessionStart;

/**
 * A Walkthrough starting, over one Outside PR, with the PR's head commit as it was launched. It is
 * recorded as a Planning session is, for its usage alone, and is never graded.
 */
type WalkthroughStartedEvent = { type: 'walkthrough.started'; walkthrough: string; pr: number; head: string } & SessionStart;

/** What every session recorded for its usage alone says as it starts. */
interface SessionStart {
  project: { repo: string };
  issue: number | null;
  worktree: string;
  launch: StartedEvent['launch'];
  route: Route;
  prompt: { sha256: string };
  headroomAtStart: QuotaAtStart | null;
}

/**
 * A Planning session, Retro session or Walkthrough ends when its Harness exits or its tab closes;
 * there is no end menu. A grill or diagnosis still open when an Attempt starts in its worktree is
 * also ended by it, `via: attempt`. Remove anyway on its worktree ends any of them, `via: removed`. The projection
 * keeps the first end.
 */
export type SessionEndedEvent = (
  | { type: 'session.ended'; session: string; via: MenulessEnd | 'attempt' | 'removed' }
  | { type: 'retro.ended'; retro: string; via: MenulessEnd | 'removed' }
  | { type: 'walkthrough.ended'; walkthrough: string; via: MenulessEnd | 'removed' }
) & { exitCode: number | null };

/** The binary Orca asks for when it launches each agent. */
const HARNESS_BINARY: Record<Harness, string> = {
  'claude-code': 'claude',
  'dsh-tui': 'dsh-tui',
};

/**
 * An Orca command override: `cph-claude` stands in for `claude`, `cph-dsh` for `dsh`. It
 * launches the Route a `cph start` planned, whichever Harness that Route names, and passes
 * every other launch straight through untouched: Orca's own "create from issue", and
 * anything without a pending-launch record, is not cph's to route or log.
 */
export async function runWrapper(options: WrapperOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const argv = options.argv ?? process.argv.slice(2);
  const selfPath = options.selfPath ?? process.argv[1] ?? fileURLToPath(import.meta.url);
  const stdinIsTTY = options.stdinIsTTY ?? process.stdin.isTTY === true;
  const stdoutIsTTY = options.stdoutIsTTY ?? process.stdout.isTTY === true;
  const invokedHarness = options.harness ?? 'claude-code';
  const realBinary = (harness: Harness): string =>
    findRealBinary(HARNESS_BINARY[harness], selfPath, env);

  // Orca also runs the override for agent detection and commit/PR messages. Those must see
  // the real binary and nothing else, uncapped. Every TTY launch below runs capped.
  if (!stdinIsTTY || !stdoutIsTTY) {
    return spawnInherited(realBinary(invokedHarness), argv, { cwd, env });
  }

  // An override bypasses Orca's `claude` shell function, so apply its profile choice here.
  const invokedEnv = invokedHarness === 'claude-code' ? applyClaudeProfile(env) : env;
  const passThrough = (): Promise<number> =>
    spawnCapped(realBinary(invokedHarness), argv, { cwd, env: invokedEnv });

  if (!env['ORCA_WORKTREE_ID']) {
    return passThrough();
  }

  const worktree = readWorktree(env, cwd);
  if (worktree === null) {
    return passThrough();
  }

  const store = new EventStore({ env });

  // A Review, an Attempt after a grill or diagnosis, and Triage all open in a worktree that already exists, so
  // records keyed by the worktree are found before the Ticket's.
  const here = canonical(localPath(worktree.path ?? cwd));
  const launchContext = { store, worktree, env, cwd, argv, invokedHarness, realBinary };
  const review = readPendingLaunch(store, pendingReviewKey(here));
  if (review !== null && review.kind === 'review') {
    return runReviewLaunch({ ...launchContext, review });
  }
  const reused = readPendingLaunch(store, pendingAttemptKey(here));
  if (reused !== null && isBuildRecord(reused)) {
    return runAttemptLaunch({ ...launchContext, planned: reused });
  }
  const atPath = readPendingLaunch(store, pendingWorktreeKey(here));
  if (atPath !== null && isPlanningRecord(atPath)) {
    return runSessionLaunch({ ...launchContext, planned: atPath });
  }
  if (atPath !== null && isRetroRecord(atPath)) {
    return runRetroLaunch({ ...launchContext, planned: atPath });
  }
  if (atPath !== null && isWalkthroughRecord(atPath)) {
    return runWalkthroughLaunch({ ...launchContext, planned: atPath });
  }

  if (worktree.linkedIssue === null) {
    return passThrough();
  }
  const key = pendingLaunchKey(resolveRepo(worktree, env, cwd), worktree.linkedIssue);
  const launch = readPendingLaunch(store, key);
  if (launch === null) {
    return passThrough();
  }
  if (isPlanningRecord(launch)) {
    return runSessionLaunch({ ...launchContext, planned: launch });
  }
  if (!isBuildRecord(launch)) {
    throw new CphError(`pending launch ${launch.key} is a ${launch.kind} but is keyed as an Attempt; delete it`);
  }

  return runAttemptLaunch({ ...launchContext, planned: launch });
}

/** Records the Attempt's start, runs its planned Route, then asks how it ended. */
async function runAttemptLaunch(context: LaunchContext & { planned: PendingLaunch }): Promise<number> {
  const { store, planned: launch, worktree, env, cwd, argv, invokedHarness } = context;
  const issue = launch.issue;
  if (issue === null) {
    throw new CphError(`pending launch ${launch.key} has no issue; only Attempt launches are wired up`);
  }

  const harness = launch.route.harness;
  const prepared = prepareHarness(launch.route, launch.prompt, context);
  const git = readGitContext(cwd, worktree, env);
  // Pending records from before an Attempt could reuse a worktree name none.
  const handedOver = launch.worktree == null ? null : readHandoffForLaunch(store, launch, cwd, worktree, git, env);

  const event: StartedEvent = {
    type: 'attempt.started',
    attempt: `att_${randomUUID()}`,
    ticket: { repo: launch.project.repo, issue, key: pendingLaunchKey(launch.project.repo, issue) },
    phase: 'build',
    kind: launch.kind,
    spec: launch.spec,
    // Pending records from before Escalation had a note field carry none.
    prompt: { sha256: store.putBlob(prepared.prompt), escalationNote: launch.escalationNote ?? null },
    base: git.base,
    ...handedOver,
    worktree: resolve(cwd),
    branch: git.branch,
    launch: prepared.launch,
    route: withVersion(launch.route, harness, prepared.harnessVersion),
    tier: launch.tier,
    ladderVersion: launch.ladderVersion,
    router: {
      size: launch.router.size,
      verifiable: launch.router.verifiable,
      source: launch.router.source,
      pick: {
        tier: launch.router.pick.tier,
        route: withVersion(launch.router.pick.route, harness, prepared.harnessVersion),
      },
    },
    tags: launch.tags,
    overrideNote: launch.note,
    prevAttempt: launch.prevAttempt,
    escalation: launch.escalation,
    headroomAtStart: spendsClaudeQuota(harness) ? quotaAtStart(readSamples(store), new Date()) : null,
  };

  // An Attempt that starts in a grill's or diagnosis's worktree ends that session, if its tab is still open.
  if (launch.worktree != null) {
    endOpenSessionsHandingOver(store, resolve(cwd));
  }
  store.append(event);
  deletePendingLaunch(store, launch.key);

  return runAttempt(store, event.attempt, env, cwd, (onSpawn) =>
    spawnHarness({ ...prepared, route: launch.route, argv, invokedHarness, cwd, onSpawn }),
  );
}

/**
 * Ends every open grill or diagnose session in this worktree with `via: attempt`, before the
 * Attempt that reuses it starts. Its handoff is what the Attempt starts on, so the session is over.
 * Its own tab, if still open, appends a second `session.ended` when it exits or closes; the
 * projection keeps the first.
 */
function endOpenSessionsHandingOver(store: EventStore, worktree: string): void {
  const target = canonical(worktree);
  for (const session of project(store.readEvents()).sessions) {
    if (ownsTicketWorktree(session.kind) && session.open && session.worktree !== null && canonical(session.worktree) === target) {
      const end: SessionEndedEvent = { type: 'session.ended', session: session.id, via: 'attempt', exitCode: null };
      store.append(end);
    }
  }
}

/**
 * What `attempt.started` records instead for a reused worktree: the base is HEAD, so the commits
 * already on the branch (the grill's or diagnosis's) fall outside the Attempt, and they are listed by name.
 */
function readHandoffContext(
  cwd: string,
  worktree: WorktreeInfo,
  git: GitContext,
  env: NodeJS.ProcessEnv,
): Pick<StartedEvent, 'base' | 'handoff'> {
  const head = readHead(cwd, env);
  if (head === null) {
    throw new CphError(`cannot work out the base commit in ${cwd}`);
  }
  const baseRefs = [worktree.baseRef, 'refs/remotes/origin/HEAD'].filter((ref) => ref !== null);
  return { base: { branch: git.base.branch, sha: head }, handoff: readHandoff({ cwd, env, baseRefs }) };
}

/** Reads the handoff, dropping the pending record if it can't be known, so a retry can start. */
function readHandoffForLaunch(
  store: EventStore,
  launch: PendingLaunch,
  cwd: string,
  worktree: WorktreeInfo,
  git: GitContext,
  env: NodeJS.ProcessEnv,
): Pick<StartedEvent, 'base' | 'handoff'> {
  try {
    return readHandoffContext(cwd, worktree, git, env);
  } catch (error) {
    deletePendingLaunch(store, launch.key);
    throw error;
  }
}

interface LaunchContext {
  store: EventStore;
  worktree: WorktreeInfo;
  env: NodeJS.ProcessEnv;
  cwd: string;
  argv: string[];
  invokedHarness: Harness;
  realBinary: (harness: Harness) => string;
}

/** What every routed launch works out before its Harness starts. */
interface PreparedHarness {
  binary: string;
  /** The env the Harness runs with, under the Claude profile for Claude Code. */
  env: NodeJS.ProcessEnv;
  harnessVersion: ReturnType<typeof readHarnessVersion>;
  /** The Claude session ID the wrapper pins, so the collector can find its transcript; null for dsh. */
  sessionId: string | null;
  /** The prompt Orca prefilled, else the one planned. */
  prompt: string;
  launch: StartedEvent['launch'];
}

/**
 * Resolves the Route's Harness (the Route decides it, not the override Orca happened to go
 * through), pins its session and writes dsh-tui's preferences before it boots.
 */
function prepareHarness(
  route: RouteChoice,
  plannedPrompt: string,
  context: Pick<LaunchContext, 'env' | 'argv' | 'realBinary'>,
): PreparedHarness {
  const { env, argv } = context;
  const harness = route.harness;
  const binary = context.realBinary(harness);
  const targetEnv = harness === 'claude-code' ? applyClaudeProfile(env) : env;
  const sessionId = harness === 'claude-code' ? randomUUID() : null;
  // dsh-tui's saved preferences outrank its config, so write the Route before it boots.
  if (harness === 'dsh-tui') {
    writeDshPrefs(route, env);
  }
  return {
    binary,
    env: targetEnv,
    harnessVersion: readHarnessVersion(binary, env),
    sessionId,
    prompt: extractPrefill(argv) ?? plannedPrompt,
    launch: {
      via: 'orca-wrapper',
      orcaWorktreeId: env['ORCA_WORKTREE_ID'] ?? null,
      sessionId,
      // Where this launch's transcripts land, since a profile can move it away from the default.
      claudeConfigDir: harness === 'claude-code' ? claudeConfigDir(targetEnv) : null,
    },
  };
}

/**
 * Records the Review's start, linked to the Attempt it reviews, runs the chosen Route, and
 * records its end when the Harness exits or the tab closes. A Review has no end menu.
 */
async function runReviewLaunch(context: LaunchContext & { review: PendingReview }): Promise<number> {
  const { store, review, worktree, env, cwd, argv, invokedHarness } = context;
  const harness = review.route.harness;
  const prepared = prepareHarness(review.route, review.prompt, context);
  const git = readGitContext(cwd, worktree, env);
  const head = readHead(cwd, env);

  const event: ReviewStartedEvent = {
    type: 'review.started',
    review: `rev_${randomUUID()}`,
    attempt: review.attempt,
    ticket: { repo: review.project.repo, issue: review.issue, key: pendingLaunchKey(review.project.repo, review.issue) },
    worktree: resolve(cwd),
    branch: git.branch,
    head,
    prompt: { sha256: store.putBlob(prepared.prompt) },
    launch: prepared.launch,
    route: withVersion(review.route, harness, prepared.harnessVersion),
    tier: review.tier,
    ladderVersion: review.ladderVersion,
    router: {
      size: review.router.size,
      verifiable: review.router.verifiable,
      source: review.router.source,
      pick: {
        tier: review.router.pick.tier,
        route: withVersion(review.router.pick.route, harness, prepared.harnessVersion),
      },
    },
    tags: review.tags,
    override: review.override,
  };
  // The Attempt must have ended before its Review starts. Nothing is written if it already has.
  endForReview(store, review.attempt);
  store.append(event);
  deletePendingLaunch(store, review.key);

  return runWithoutMenu(
    (onSpawn) => spawnHarness({ ...prepared, route: review.route, argv, invokedHarness, cwd, onSpawn }),
    (via, exitCode) => {
      const end: ReviewEndedEvent = { type: 'review.ended', review: event.review, via, exitCode };
      store.append(end);
    },
    // The Review opens the PR, so the Attempt is collected now rather than at the next Refresh.
    () => collectAfterEnd(store, review.attempt, env),
  );
}

/** Records a Planning session's start and end around the fixed Planning Route it was planned on. */
function runSessionLaunch(context: LaunchContext & { planned: PendingSession }): Promise<number> {
  const id = `ses_${randomUUID()}`;
  const { kind } = context.planned;
  return runRecordedSession(context, id, {
    started: (start): SessionStartedEvent => ({ type: 'session.started', session: id, kind, ...start }),
    ended: (via, exitCode) => ({ type: 'session.ended', session: id, via, exitCode }),
  });
}

/** Records a Retro session's start, which clears its Retro candidate, and its end. */
function runRetroLaunch(context: LaunchContext & { planned: PendingRetro }): Promise<number> {
  const id = `ret_${randomUUID()}`;
  const { attempt } = context.planned;
  return runRecordedSession(context, id, {
    started: (start): RetroStartedEvent => ({ type: 'retro.started', retro: id, attempt, ...start }),
    ended: (via, exitCode) => ({ type: 'retro.ended', retro: id, via, exitCode }),
  });
}

/** Records a Walkthrough's start, naming its Outside PR and the head it was launched on, and its end. */
function runWalkthroughLaunch(context: LaunchContext & { planned: PendingWalkthrough }): Promise<number> {
  const id = `wlk_${randomUUID()}`;
  const { pr, head } = context.planned;
  return runRecordedSession(context, id, {
    started: (start): WalkthroughStartedEvent => ({ type: 'walkthrough.started', walkthrough: id, pr, head, ...start }),
    ended: (via, exitCode) => ({ type: 'walkthrough.ended', walkthrough: id, via, exitCode }),
  });
}

/**
 * Runs a session recorded for its usage alone: appends its start, runs the planned Route, appends
 * its end when the Harness exits or the tab closes, then collects it. There is no end menu.
 */
async function runRecordedSession(
  context: LaunchContext & { planned: PendingSession | PendingRetro | PendingWalkthrough },
  id: string,
  events: {
    started: (start: SessionStart) => SessionStartedEvent | RetroStartedEvent | WalkthroughStartedEvent;
    ended: (via: MenulessEnd, exitCode: number | null) => SessionEndedEvent;
  },
): Promise<number> {
  const { store, planned, env, cwd, argv, invokedHarness } = context;
  const harness = planned.route.harness;
  const prepared = prepareHarness(planned.route, planned.prompt, context);

  store.append(
    events.started({
      project: planned.project,
      issue: 'issue' in planned ? planned.issue : null,
      worktree: resolve(cwd),
      launch: prepared.launch,
      route: withVersion(planned.route, harness, prepared.harnessVersion),
      prompt: { sha256: store.putBlob(prepared.prompt) },
      headroomAtStart: spendsClaudeQuota(harness) ? quotaAtStart(readSamples(store), new Date()) : null,
    }),
  );
  deletePendingLaunch(store, planned.key);

  const code = await runWithoutMenu(
    (onSpawn) => spawnHarness({ ...prepared, route: planned.route, argv, invokedHarness, cwd, onSpawn }),
    (via, exitCode) => {
      store.append(events.ended(via, exitCode));
    },
  );
  collectAfterEnd(store, id, env);
  return code;
}

/**
 * Runs a Harness that has no end menu (a Review, a Planning session, a Retro session or a Walkthrough), recording its end once:
 * on exit, or on SIGHUP when the tab closes. `afterEnd` then runs either way, once the Harness is
 * gone or told to go.
 */
async function runWithoutMenu(
  launch: (onSpawn: (child: ChildProcess) => void) => Promise<number>,
  recordEnd: (via: MenulessEnd, exitCode: number | null) => void,
  afterEnd: () => void = () => {},
): Promise<number> {
  let child: ChildProcess | null = null;
  let ended = false;
  const end = (via: MenulessEnd, exitCode: number | null): void => {
    if (ended) {
      return;
    }
    ended = true;
    recordEnd(via, exitCode);
  };
  const hangUp = (): never => {
    end('sighup', null);
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGHUP');
    }
    afterEnd();
    process.exit(SIGHUP_EXIT);
  };
  const ignoreInterrupt = (): void => {};

  process.on('SIGHUP', hangUp);
  process.on('SIGINT', ignoreInterrupt);
  try {
    const code = await launch((spawned) => {
      child = spawned;
    });
    end('exit', code);
    afterEnd();
    return code;
  } finally {
    process.off('SIGHUP', hangUp);
    process.off('SIGINT', ignoreInterrupt);
  }
}

interface HarnessLaunch {
  route: RouteChoice;
  binary: string;
  env: NodeJS.ProcessEnv;
  sessionId: string | null;
  prompt: string;
  argv: readonly string[];
  invokedHarness: Harness;
  cwd: string;
  onSpawn: (child: ChildProcess) => void;
}

/** Starts the Route's Harness with the pinned model and effort, as an Attempt or a Review runs it. */
function spawnHarness(launch: HarnessLaunch): Promise<number> {
  const { route, binary, env, sessionId, prompt, argv, invokedHarness, cwd, onSpawn } = launch;
  if (route.harness === 'claude-code' && sessionId !== null) {
    return spawnCapped(binary, claudeLaunchArgs(route, sessionId, prompt, argv, invokedHarness), {
      cwd,
      env: { ...env, CLAUDE_CODE_EFFORT_LEVEL: route.effort },
      onSpawn,
    });
  }
  return spawnCapped(binary, dshLaunchArgs(prompt), { cwd, env, onSpawn });
}

/** Claude Code's pinned Route, keeping only the launch arguments Orca meant for it. */
function claudeLaunchArgs(
  route: RouteChoice,
  sessionId: string,
  prompt: string,
  orcaArgs: readonly string[],
  invokedHarness: Harness,
): string[] {
  // A dsh override's arguments (the workspace target) mean nothing to Claude Code, so the
  // planned prompt is the only thing Claude gets from it.
  const forwarded =
    invokedHarness === 'claude-code' ? stripPinnedFlags(orcaArgs) : ['--prefill', prompt];
  return [
    '--model',
    route.model,
    '--effort',
    route.effort,
    '--session-id',
    sessionId,
    ...forwarded,
  ];
}

/** The logged Route carries the Harness version, but only for the Harness that actually ran. */
function withVersion(
  choice: RouteChoice,
  launchedHarness: RouteChoice['harness'],
  version: string,
): Route {
  return {
    harness: choice.harness,
    harnessVersion: choice.harness === launchedHarness ? version : null,
    model: choice.model,
    effort: choice.effort,
  };
}

/** Exit code for a process ended by SIGHUP, as a shell would report it. */
const SIGHUP_EXIT = 129;

/**
 * Runs the Harness, then the end menu. Closing the tab (SIGHUP) at any point still records
 * that the Attempt ended, with no reason. An Attempt already ended elsewhere (`cph done`,
 * `cph abandon`, the page, or a Review launched on it) skips the menu.
 */
async function runAttempt(
  store: EventStore,
  attempt: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  launch: (onSpawn: (child: ChildProcess) => void) => Promise<number>,
): Promise<number> {
  let harness: ChildProcess | null = null;

  const hangUp = (): never => {
    recordEnd(store, attempt, 'sighup', NO_ANSWERS);
    if (harness !== null && harness.exitCode === null && harness.signalCode === null) {
      harness.kill('SIGHUP');
    }
    process.exit(SIGHUP_EXIT);
  };
  // The Harness owns Ctrl-C while it runs; the wrapper must survive it to show the menu.
  const ignoreInterrupt = (): void => {};

  process.on('SIGHUP', hangUp);
  process.on('SIGINT', ignoreInterrupt);
  try {
    const code = await launch((child) => {
      harness = child;
    });
    process.off('SIGINT', ignoreInterrupt);

    if (findEnd(store.readEvents(), attempt) === null) {
      const menu = await askEndMenu({ escalationRefusal: escalationRefusal(store, env, attempt) });
      if (menu === HANGUP) {
        return hangUp();
      }
      const { escalationNote, ...answers } = menu;
      if (answers.reason === 'escalated') {
        escalateFromMenu(store, attempt, answers, escalationNote, { env, cwd });
      } else {
        recordEnd(store, attempt, 'menu', answers);
      }
    }
    collectAfterEnd(store, attempt, env);
    return code;
  } finally {
    process.off('SIGHUP', hangUp);
    process.off('SIGINT', ignoreInterrupt);
  }
}

/**
 * Escalates from the end menu: the next Attempt is launched first and the end recorded after, so
 * a refusal or failed launch leaves this Attempt open for `cph escalate` to try again.
 */
function escalateFromMenu(
  store: EventStore,
  attempt: string,
  answers: EndAnswers,
  note: string | null,
  options: LaunchOptions,
): void {
  try {
    escalate(store, options, attempt, { to: null, note });
  } catch (error) {
    process.stderr.write(
      `cph: could not escalate ${attempt} (${messageOf(error)}); run \`cph escalate\` or \`cph abandon\`\n`,
    );
    return;
  }
  recordEnd(store, attempt, 'menu', answers);
}

/** A failed collection must not cost the Attempt (or session) its exit code; `cph collect` retries it. */
function collectAfterEnd(store: EventStore, id: string, env: NodeJS.ProcessEnv): void {
  try {
    collectOne(store, env, id);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`cph: could not collect ${id} (${message}); run \`cph collect\` later\n`);
  }
}

/** Orca passes the composer's text as `--prefill <text>` (or `--prefill=<text>`). */
export function extractPrefill(args: readonly string[]): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--prefill') {
      return args[index + 1] ?? '';
    }
    if (arg?.startsWith('--prefill=')) {
      return arg.slice('--prefill='.length);
    }
  }
  return null;
}

/** The pinned Route wins over any model, effort or session ID Orca happened to pass. */
function stripPinnedFlags(args: readonly string[]): string[] {
  const kept: string[] = [];
  const pinned = new Set(['--model', '--effort', '--session-id']);

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      continue;
    }
    if (pinned.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.includes('=') && pinned.has(arg.slice(0, arg.indexOf('=')))) {
      continue;
    }
    kept.push(arg);
  }

  return kept;
}
