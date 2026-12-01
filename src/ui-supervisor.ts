import { fork, spawn, type ChildProcess } from 'node:child_process';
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

/** How often HEAD is read; a new commit is built once HEAD has rested on it for two reads. */
const DEFAULT_POLL_MS = 1_000;

/** The commit HEAD points to in `checkout`, or null when it is detached or unreadable. */
export function attachedHead(checkout: string, env: NodeJS.ProcessEnv): string | null {
  const opts = { cwd: checkout, env };
  try {
    if (captureCommand('git', ['symbolic-ref', '-q', 'HEAD'], opts).status !== 0) {
      return null;
    }
    const head = captureCommand('git', ['rev-parse', 'HEAD'], opts);
    return head.status === 0 ? head.stdout.trim() || null : null;
  } catch {
    return null;
  }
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
  const pollMs = Number(env['CPH_UI_UPDATE_POLL_MS']) || DEFAULT_POLL_MS;
  const short = (sha: string): string => sha.slice(0, 7);

  let running = options.head;
  /** The last commit whose lockfile is installed. */
  let installed = options.head;
  /** The last commit that failed, which is not tried again until HEAD moves on. */
  let failed: string | null = null;
  let seen = options.head;
  let seenSince = Date.now();
  let busy = false;
  let stopping = false;
  let port = options.port;
  let localUrl: string | null = null;
  let server: ChildProcess;
  let retiring: ChildProcess | null = null;
  let command: ChildProcess | null = null;
  let finish: (code: number) => void = () => {};

  const start = (version: string, open: boolean): ChildProcess => {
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
      command = child;
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
      child.once('error', (error) => resolve(`cannot run pnpm: ${messageOf(error)}`));
      child.once('close', (code) => {
        command = null;
        resolve(code === 0 ? null : output.trim() || `pnpm ${args.join(' ')} failed (exit ${String(code)})`);
      });
    });

  const lockfileChanged = (from: string, to: string): boolean =>
    captureCommand('git', ['diff', '--quiet', from, to, '--', 'pnpm-lock.yaml'], { cwd: CHECKOUT, env }).status !== 0;

  /** Whether the page has a `cph grade` going, which a restart would orphan. */
  const grading = async (): Promise<boolean> => {
    if (localUrl === null) return false;
    try {
      const response = await fetch(new URL('api/grading', localUrl));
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
        server.send({ type: 'update-failed', failed: update } satisfies SupervisorMessage);
        return;
      }
      const latest = attachedHead(CHECKOUT, env);
      if (latest === null || latest === commit) break;
      commit = latest;
      seen = latest;
    }
    while ((await grading()) && !stopping) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    if (stopping) return;
    // Retired first, so its exit doesn't end cph ui; it must free the port before the next binds.
    retiring = server;
    await stopChild(server);
    if (stopping) {
      finish(0);
      return;
    }
    server = start(commit, false);
    running = commit;
    failed = null;
    stdout.write(`cph ui: restarted on ${short(commit)}\n`);
  };

  const poll = (): void => {
    if (busy || stopping) return;
    const head = attachedHead(CHECKOUT, env);
    if (head === null) return;
    if (head !== seen) {
      seen = head;
      seenSince = Date.now();
      return;
    }
    if (head === running || head === failed || Date.now() - seenSince < 2 * pollMs) return;
    busy = true;
    update(head)
      .catch((error: unknown) => stderr.write(`cph ui: update failed: ${messageOf(error)}\n`))
      .finally(() => {
        busy = false;
      });
  };

  return new Promise<number>((resolve) => {
    const timer = setInterval(poll, pollMs);
    const stop = (): void => {
      stopping = true;
      command?.kill();
      void stopChild(server);
    };
    finish = (code) => {
      clearInterval(timer);
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve(code);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    server = start(running, options.open);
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
