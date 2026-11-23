import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { findEnd, NO_ANSWERS, recordEnd } from './attempt.js';
import { claudeConfigDir } from './claude-transcripts.js';
import { collectOne } from './collector.js';
import type { Harness, Route, RouteChoice } from './config.js';
import { dshLaunchArgs, writeDshPrefs } from './dsh.js';
import { askEndMenu, HANGUP } from './end-menu.js';
import { CphError } from './errors.js';
import { spawnInherited } from './exec.js';
import { readGitContext } from './git.js';
import { applyClaudeProfile, findRealBinary, readHarnessVersion } from './harness.js';
import { readWorktree, resolveRepo, type WorktreeInfo } from './orca.js';
import {
  deletePendingLaunch,
  pendingLaunchKey,
  readPendingLaunch,
  type BuildKind,
  type PendingLaunch,
} from './pending.js';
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
  prompt: { sha256: string; escalationNote: null };
  base: { branch: string; sha: string };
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
  headroomAtStart: null;
}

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
  // the real binary and nothing else.
  if (!stdinIsTTY || !stdoutIsTTY) {
    return spawnInherited(realBinary(invokedHarness), argv, { cwd, env });
  }

  // An override bypasses Orca's `claude` shell function, so apply its profile choice here.
  const invokedEnv = invokedHarness === 'claude-code' ? applyClaudeProfile(env) : env;
  const passThrough = (): Promise<number> =>
    spawnInherited(realBinary(invokedHarness), argv, { cwd, env: invokedEnv });

  if (!env['ORCA_WORKTREE_ID']) {
    return passThrough();
  }

  const worktree = readWorktree(env, cwd);
  if (worktree === null) {
    return passThrough();
  }

  const store = new EventStore({ env });
  const key = pendingKeyFor(worktree, env, cwd);
  const launch = readPendingLaunch(store, key);
  if (launch === null) {
    return passThrough();
  }

  const issue = launch.issue;
  if (issue === null) {
    throw new CphError(`pending launch ${launch.key} has no issue; only Attempt launches are wired up`);
  }

  // The Route decides the Harness, not the override Orca happened to go through.
  const harness = launch.route.harness;
  const targetBinary = realBinary(harness);
  const targetEnv = harness === 'claude-code' ? applyClaudeProfile(env) : env;

  const harnessVersion = readHarnessVersion(targetBinary, env);
  const git = readGitContext(cwd, worktree, env);
  const sessionId = harness === 'claude-code' ? randomUUID() : null;
  const prompt = extractPrefill(argv) ?? launch.prompt;

  // dsh-tui's saved preferences outrank its config, so write the Route before it boots.
  if (harness === 'dsh-tui') {
    writeDshPrefs(launch.route, env);
  }

  const event: StartedEvent = {
    type: 'attempt.started',
    attempt: `att_${randomUUID()}`,
    ticket: { repo: launch.project.repo, issue, key: launch.key },
    phase: 'build',
    kind: launch.kind,
    spec: launch.spec,
    prompt: { sha256: store.putBlob(prompt), escalationNote: null },
    base: git.base,
    worktree: resolve(cwd),
    branch: git.branch,
    launch: {
      via: 'orca-wrapper',
      orcaWorktreeId: env['ORCA_WORKTREE_ID'] ?? null,
      sessionId,
      // Where this launch's transcripts land, since a profile can move it away from the default.
      claudeConfigDir: harness === 'claude-code' ? claudeConfigDir(targetEnv) : null,
    },
    route: withVersion(launch.route, harness, harnessVersion),
    tier: launch.tier,
    ladderVersion: launch.ladderVersion,
    router: {
      size: launch.router.size,
      verifiable: launch.router.verifiable,
      source: launch.router.source,
      pick: {
        tier: launch.router.pick.tier,
        route: withVersion(launch.router.pick.route, harness, harnessVersion),
      },
    },
    tags: launch.tags,
    overrideNote: launch.note,
    prevAttempt: launch.prevAttempt,
    escalation: launch.escalation,
    headroomAtStart: null,
  };

  store.append(event);
  deletePendingLaunch(store, key);

  return runAttempt(store, event.attempt, env, (onSpawn) => {
    if (harness === 'claude-code' && sessionId !== null) {
      return spawnInherited(targetBinary, claudeLaunchArgs(launch.route, sessionId, prompt, argv, invokedHarness), {
        cwd,
        env: { ...targetEnv, CLAUDE_CODE_EFFORT_LEVEL: launch.route.effort },
        onSpawn,
      });
    }
    return spawnInherited(targetBinary, dshLaunchArgs(prompt), { cwd, env: targetEnv, onSpawn });
  });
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

/**
 * The worktree's key into the pending-launch records: the Ticket for an issue launch, or the
 * worktree path for a launch without one.
 */
function pendingKeyFor(worktree: WorktreeInfo, env: NodeJS.ProcessEnv, cwd: string): string {
  if (worktree.linkedIssue === null) {
    return `worktree:${resolve(worktree.path ?? cwd)}`;
  }
  return pendingLaunchKey(resolveRepo(worktree, env, cwd), worktree.linkedIssue);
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
 * that the Attempt ended, with no reason. An Attempt already ended from the shell
 * (`cph done`, `cph abandon`) skips the menu.
 */
async function runAttempt(
  store: EventStore,
  attempt: string,
  env: NodeJS.ProcessEnv,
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
      const answers = await askEndMenu();
      if (answers === HANGUP) {
        return hangUp();
      }
      recordEnd(store, attempt, 'menu', answers);
    }
    collectAfterEnd(store, attempt, env);
    return code;
  } finally {
    process.off('SIGHUP', hangUp);
    process.off('SIGINT', ignoreInterrupt);
  }
}

/** A failed collection must not cost the Attempt its exit code; `cph collect` retries it. */
function collectAfterEnd(store: EventStore, attempt: string, env: NodeJS.ProcessEnv): void {
  try {
    collectOne(store, env, attempt);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`cph: could not collect ${attempt} (${message}); run \`cph collect\` later\n`);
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
