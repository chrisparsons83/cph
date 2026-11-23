import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { findEnd, NO_ANSWERS, recordEnd } from './attempt.js';
import { claudeConfigDir } from './claude-transcripts.js';
import { collectOne } from './collector.js';
import type { Route, RouteChoice } from './config.js';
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
  launch: { via: 'orca-wrapper'; orcaWorktreeId: string | null; sessionId: string; claudeConfigDir: string };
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

/**
 * The Orca command override for `claude`. It launches the Route a `cph start` planned, and
 * passes every other launch straight through untouched: Orca's own "create from issue", and
 * anything without a pending-launch record, is not cph's to route or log.
 */
export async function runWrapper(options: WrapperOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const argv = options.argv ?? process.argv.slice(2);
  const selfPath = options.selfPath ?? process.argv[1] ?? fileURLToPath(import.meta.url);
  const stdinIsTTY = options.stdinIsTTY ?? process.stdin.isTTY === true;
  const stdoutIsTTY = options.stdoutIsTTY ?? process.stdout.isTTY === true;

  const realClaude = findRealBinary('claude', selfPath, env);

  // Orca also runs the override for agent detection and commit/PR messages. Those must see
  // the real binary and nothing else.
  if (!stdinIsTTY || !stdoutIsTTY) {
    return spawnInherited(realClaude, argv, { cwd, env });
  }

  // An override bypasses Orca's `claude` shell function, so apply its profile choice here.
  const launchEnv = applyClaudeProfile(env);
  const passThrough = (): Promise<number> =>
    spawnInherited(realClaude, argv, { cwd, env: launchEnv });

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

  if (launch.route.harness !== 'claude-code') {
    throw new CphError(
      `this launch is planned for ${launch.route.harness}; the dsh wrapper is not wired up yet`,
    );
  }

  const issue = launch.issue;
  if (issue === null) {
    throw new CphError(`pending launch ${launch.key} has no issue; only Attempt launches are wired up`);
  }

  const harnessVersion = readHarnessVersion(realClaude, env);
  const git = readGitContext(cwd, worktree, env);
  const sessionId = randomUUID();
  const prompt = extractPrefill(argv) ?? launch.prompt;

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
      claudeConfigDir: claudeConfigDir(launchEnv),
    },
    route: withVersion(launch.route, launch.route.harness, harnessVersion),
    tier: launch.tier,
    ladderVersion: launch.ladderVersion,
    router: {
      size: launch.router.size,
      verifiable: launch.router.verifiable,
      source: launch.router.source,
      pick: {
        tier: launch.router.pick.tier,
        route: withVersion(launch.router.pick.route, launch.route.harness, harnessVersion),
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

  const launchArgs = [
    '--model',
    launch.route.model,
    '--effort',
    launch.route.effort,
    '--session-id',
    sessionId,
    ...stripPinnedFlags(argv),
  ];

  return runAttempt(store, event.attempt, env, (onSpawn) =>
    spawnInherited(realClaude, launchArgs, {
      cwd,
      env: { ...launchEnv, CLAUDE_CODE_EFFORT_LEVEL: launch.route.effort },
      onSpawn,
    }),
  );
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
