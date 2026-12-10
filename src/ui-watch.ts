import { spawn, type ChildProcess } from 'node:child_process';

/** How often `cph ui` collects the in-flight work. */
export const DEFAULT_WATCH_MS = 30_000;

/**
 * The watcher loop while `cph ui` runs: about every 30s (`CPH_UI_WATCH_MS`, 0 for none) it runs
 * `cph collect --in-flight` as a child process, so the `gh` and git calls it makes never hold up
 * the page's requests. A pass still running when the next is due is left to finish, not doubled
 * up; a pass that fails only costs that pass. Returns the function that stops it.
 */
export function watchInFlight(env: NodeJS.ProcessEnv, stderr: NodeJS.WritableStream): () => void {
  const interval = watchInterval(env);
  if (interval === 0) {
    return () => {};
  }
  let running: ChildProcess | null = null;
  const pass = (): void => {
    if (running !== null) return;
    try {
      // The same entry point and loader this process runs under, so `--dev` (tsx) works too.
      const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, 'collect', '--in-flight'], {
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      running = child;
      child.stderr?.on('data', (chunk: Buffer) => stderr.write(chunk));
      child.once('error', (error) => {
        stderr.write(`cph ui: the in-flight watcher could not run: ${error.message}\n`);
        running = null;
      });
      child.once('exit', () => {
        running = null;
      });
    } catch (error) {
      stderr.write(`cph ui: the in-flight watcher could not run: ${String(error)}\n`);
      running = null;
    }
  };
  const timer = setInterval(pass, interval);
  timer.unref();
  return () => {
    clearInterval(timer);
    running?.kill();
  };
}

function watchInterval(env: NodeJS.ProcessEnv): number {
  const configured = env['CPH_UI_WATCH_MS'];
  if (configured === undefined || configured.trim() === '') return DEFAULT_WATCH_MS;
  const value = Number(configured);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_WATCH_MS;
}
