import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';

import type { CommandContext } from './end-commands.js';
import { CphError } from './errors.js';
import { createUiServer } from './ui-server.js';

export const DEFAULT_UI_PORT = 4747;

/** Loopback only: the page is never reachable from another machine. */
const HOST = '127.0.0.1';

/**
 * `cph ui [--port N] [--no-open]`: serves the page on localhost and opens the browser, then
 * runs until interrupted.
 */
export async function runUi(args: string[], context: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: { port: { type: 'string' }, 'no-open': { type: 'boolean' } },
  });
  const port = values.port === undefined ? DEFAULT_UI_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new CphError(`--port must be a port number, not "${String(values.port)}"`);
  }

  const server = createUiServer({ env: context.env, cwd: context.cwd });
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      reject(
        error.code === 'EADDRINUSE'
          ? new CphError(`port ${port} is in use; is cph ui already running? (pick another with --port)`)
          : error,
      );
    });
    server.listen(port, HOST, resolve);
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : port;
  const url = `http://${HOST}:${actualPort}/`;
  context.stdout.write(`cph ui: ${url} (Ctrl-C to stop)\n`);
  if (values['no-open'] !== true) {
    openBrowser(url, context.env);
  }

  await new Promise<void>((resolve) => {
    const stop = (): void => {
      server.close(() => resolve());
      server.closeAllConnections();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  return 0;
}

/** `$BROWSER` when set, otherwise the platform's opener. A failure only costs the auto-open. */
function openBrowser(url: string, env: NodeJS.ProcessEnv): void {
  const [command, ...args] = browserCommand(env);
  if (command === undefined) {
    return;
  }
  try {
    const child = spawn(command, [...args, url], { env, stdio: 'ignore', detached: true });
    child.once('error', () => {});
    child.unref();
  } catch {
    // The URL is printed, so the page can still be opened by hand.
  }
}

function browserCommand(env: NodeJS.ProcessEnv): string[] {
  const explicit = env['BROWSER']?.trim();
  if (explicit) {
    return [explicit];
  }
  switch (process.platform) {
    case 'darwin':
      return ['open'];
    case 'win32':
      return ['explorer.exe'];
    default:
      // Under WSL, xdg-open usually has no browser; hand the URL to Windows instead.
      return env['WSL_DISTRO_NAME'] ? ['explorer.exe'] : ['xdg-open'];
  }
}
