import { fork, spawn, type ChildProcess } from 'node:child_process';
import { watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { CommandContext } from './end-commands.js';
import { messageOf } from './errors.js';
import { captureCommand } from './exec.js';
import { SUPERVISED_ENV, VERSION_ENV, type FailedUpdate, type ServerMessage, type SupervisorMessage } from './ui-update.js';

/**
 * The supervisor's own code only changes when the human restarts `cph ui`, so it stays small:
 * it runs the real server as a child, watches the commit its checkout's HEAD points to, and
 * after `pnpm build` succeeds for a new commit swaps the child for one built from it.
 */

/** The cph checkout this module was built in. */
export const CHECKOUT = fileURLToPath(new URL('../', import.meta.url));
const CLI = fileURLToPath(new URL('./cli.js', import.meta.url));

/** How long git's files must be quiet before HEAD is read, so a pull or rebase builds once. */
const DEFAULT_DELAY_MS = 1_000;
/** How often a built update asks whether the page's `cph grade` has ended. */
const GRADING_CHECK_MS = 1_000;
/** How long the server gets to answer whether it is grading. */
const GRADING_TIMEOUT_MS = 5_000;

/** Git's trimmed output in `checkout`, or null when it fails or prints nothing. */
function gitLine(checkout: string, env: NodeJS.ProcessEnv, args: string[]): string | null {
  try {
    const result = captureCommand('git', args, { cwd: checkout, env });
    return result.status === 0 ? result.stdout.trim() || null : null;
  } catch {
    return null;
  }
}

/** The commit HEAD points to in `checkout`, or null when it is detached or unreadable. */
export function attachedHead(checkout: string, env: NodeJS.ProcessEnv): string | null {
  return gitLine(checkout, env, ['symbolic-ref', '-q', 'HEAD']) === null ? null : gitLine(checkout, env, ['rev-parse', 'HEAD']);
}

/**
 * Calls `changed` whenever git writes HEAD, the current branch's ref or `packed-refs` in
 * `checkout`, so nothing runs while the checkout sits still. Git replaces each by renaming a
 * lock file over it, so the folders are watched rather than the files. A branch in a subfolder
 * (`fix/x`) has each folder on its way watched as well, so `git pack-refs` deleting
 * `refs/heads/fix/` and a later commit recreating it are seen and the watch follows. `follow`
 * moves the branch watch to wherever HEAD points now.
 */
function watchHead(checkout: string, env: NodeJS.ProcessEnv, changed: () => void): { follow(): void; close(): void } {
  const git = (args: string[]): string | null => gitLine(checkout, env, args);
  const watchFolder = (path: string, names: string[]): FSWatcher | null => {
    try {
      const watcher = watch(path, { persistent: false }, (_event, name) => {
        if (name !== null && names.includes(name)) {
          changed();
          // A folder on the branch's way came or went, so the watches below it are redone.
          if (path !== gitDir && path !== commonDir) rewatchBranch();
        }
      });
      watcher.on('error', () => watcher.close());
      return watcher;
    } catch {
      return null;
    }
  };
  const gitDir = git(['rev-parse', '--path-format=absolute', '--git-dir']);
  const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const fixed: Array<FSWatcher | null> = [];
  if (gitDir !== null) fixed.push(watchFolder(gitDir, gitDir === commonDir ? ['HEAD', 'packed-refs'] : ['HEAD']));
  if (commonDir !== null && commonDir !== gitDir) fixed.push(watchFolder(commonDir, ['packed-refs']));

  /** HEAD's ref, e.g. `refs/heads/fix/x`. */
  let ref: string | null = null;
  let branchWatchers: Array<FSWatcher | null> = [];
  /** Watches `refs/heads`, `refs/heads/fix`, … each for the next name on the way to the ref. */
  const rewatchBranch = (): void => {
    for (const watcher of branchWatchers) watcher?.close();
    branchWatchers = [];
    if (ref === null || commonDir === null) return;
    const parts = ref.split('/');
    for (let depth = 2; depth < parts.length; depth += 1) {
      branchWatchers.push(watchFolder(join(commonDir, ...parts.slice(0, depth)), [parts[depth]!]));
    }
  };
  const follow = (): void => {
    const now = git(['symbolic-ref', '-q', 'HEAD']);
    if (now === ref) return;
    ref = now;
    rewatchBranch();
  };
  follow();
  return {
    follow,
    close: () => {
      for (const watcher of [...fixed, ...branchWatchers]) watcher?.close();
    },
  };
}

export interface SuperviseOptions {
  /** `cph ui`'s flags for the server, without `--port` and `--no-open`. */
  serverArgs: string[];
  port: number;
  open: boolean;
  /** The commit HEAD points to now, which the first server is taken to be built from. */
  head: string;
}

/** Runs `cph ui` as a supervised child server, replacing it after each successful update. */
export function superviseUi(options: SuperviseOptions, context: CommandContext): Promise<number> {
  const { env, stdout, stderr } = context;
  const delayMs = Number(env['CPH_UI_UPDATE_DELAY_MS']) || DEFAULT_DELAY_MS;
  const short = (sha: string): string => sha.slice(0, 7);

  let running = options.head;
  /** The last commit whose lockfile is installed. */
  let installed = options.head;
  /** The last commit that failed, which is not tried again until HEAD moves on. */
  let failed: string | null = null;
  let updating = false;
  /** Git wrote something while an update was going, so HEAD is read again after it. */
  let movedDuringUpdate = false;
  let quiet: NodeJS.Timeout | undefined;
  let watcher: { follow(): void; close(): void } | undefined;
  let stopping = false;
  let port = options.port;
  let localUrl: string | null = null;
  let server: ChildProcess;
  let retiring: ChildProcess | null = null;
  /** The `pnpm install` or `pnpm build` running now, which a Ctrl-C stops. */
  let pnpmStep: ChildProcess | null = null;
  let finish: (code: number) => void = () => {};

  const start = (version: string, open: boolean, restart: boolean): ChildProcess => {
    const args = ['ui', ...options.serverArgs, '--port', String(port), ...(open ? [] : ['--no-open'])];
    const child = fork(CLI, args, {
      cwd: context.cwd,
      env: { ...env, [SUPERVISED_ENV]: '1', [VERSION_ENV]: version },
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    child.on('message', (message: ServerMessage) => {
      if (message.type === 'listening') {
        port = message.port;
        localUrl = message.localUrl;
      }
    });
    // A server that ends on its own (a bind error, a Ctrl-C to the whole terminal) ends cph ui.
    child.once('exit', (code, signal) => {
      if (child === server && child !== retiring) {
        if (restart && !stopping) {
          stderr.write(`cph ui: the server restarted on ${short(version)} exited (${signal ?? `code ${String(code)}`})\n`);
        }
        finish(code ?? (signal === 'SIGINT' || signal === 'SIGTERM' ? 0 : 1));
      }
    });
    return child;
  };

  /** Runs one `pnpm` step in the checkout, resolving with its output on failure. */
  const pnpm = (args: string[]): Promise<string | null> =>
    new Promise((resolve) => {
      let output = '';
      const child = spawn('pnpm', args, { cwd: CHECKOUT, env, stdio: ['ignore', 'pipe', 'pipe'] });
      pnpmStep = child;
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
      child.once('error', (error) => resolve(`cannot run pnpm: ${messageOf(error)}`));
      child.once('close', (code) => {
        pnpmStep = null;
        resolve(code === 0 ? null : output.trim() || `pnpm ${args.join(' ')} failed (exit ${String(code)})`);
      });
    });

  const lockfileChanged = (from: string, to: string): boolean =>
    captureCommand('git', ['diff', '--quiet', from, to, '--', 'pnpm-lock.yaml'], { cwd: CHECKOUT, env }).status !== 0;

  /** Whether the page has a `cph grade` going, which a restart would orphan. */
  const grading = async (): Promise<boolean> => {
    if (localUrl === null) return false;
    try {
      const response = await fetch(new URL('api/grading', localUrl), { signal: AbortSignal.timeout(GRADING_TIMEOUT_MS) });
      const body = (await response.json()) as { running?: unknown };
      return body.running !== null && body.running !== undefined;
    } catch {
      return false;
    }
  };

  const update = async (target: string): Promise<void> => {
    let commit = target;
    for (;;) {
      stdout.write(`cph ui: HEAD moved to ${short(commit)}; rebuilding\n`);
      let error: string | null = null;
      if (lockfileChanged(installed, commit)) {
        error = await pnpm(['install', '--frozen-lockfile']);
        if (error === null) installed = commit;
      }
      error ??= await pnpm(['build']);
      if (stopping) return;
      if (error !== null) {
        failed = commit;
        stderr.write(`cph ui: update to ${short(commit)} failed to build; still running ${short(running)}\n${error}\n`);
        const update: FailedUpdate = { to: commit, running, message: error };
        // The callback takes the error of a server that has already gone, which would otherwise throw.
        server.send({ type: 'update-failed', failed: update } satisfies SupervisorMessage, () => {});
        return;
      }
      const latest = attachedHead(CHECKOUT, env);
      if (latest === null || latest === commit) break;
      commit = latest;
    }
    while ((await grading()) && !stopping) {
      await new Promise((resolve) => setTimeout(resolve, GRADING_CHECK_MS));
    }
    if (stopping) return;
    // Retired first, so its exit doesn't end cph ui; it must free the port before the next binds.
    retiring = server;
    await stopChild(server);
    if (stopping) {
      finish(0);
      return;
    }
    server = start(commit, false, true);
    running = commit;
    failed = null;
    stdout.write(`cph ui: restarted on ${short(commit)}\n`);
  };

  /** Reads HEAD and updates to it when it is a new commit on a branch. */
  const check = (): void => {
    if (stopping) return;
    if (updating) {
      movedDuringUpdate = true;
      return;
    }
    watcher?.follow();
    // Mid-rebase HEAD is detached; the rebase's last write brings it back to a branch.
    const head = attachedHead(CHECKOUT, env);
    if (head === null || head === running || head === failed) return;
    updating = true;
    update(head)
      .catch((error: unknown) => stderr.write(`cph ui: update failed: ${messageOf(error)}\n`))
      .finally(() => {
        updating = false;
        if (movedDuringUpdate) {
          movedDuringUpdate = false;
          check();
        }
      });
  };

  const changed = (): void => {
    clearTimeout(quiet);
    quiet = setTimeout(check, delayMs);
  };

  return new Promise<number>((resolve) => {
    watcher = watchHead(CHECKOUT, env, changed);
    const stop = (): void => {
      stopping = true;
      pnpmStep?.kill();
      void stopChild(server);
    };
    finish = (code) => {
      // An update still building must not start a server once cph ui has ended.
      stopping = true;
      clearTimeout(quiet);
      watcher?.close();
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve(code);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    server = start(running, options.open, false);
  });
}

function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
  });
}
