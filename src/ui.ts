import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';

import type { CommandContext } from './end-commands.js';
import { CphError, messageOf } from './errors.js';
import { DEFAULT_UI_HOST, isWildcard, parseUiHost, wildcardError } from './ui-host.js';
import { createUiServer } from './ui-server.js';

export const DEFAULT_UI_PORT = 4747;

/**
 * `cph ui [--port N] [--host ADDRESS] [--no-open]`: serves the page on localhost (or the given
 * Tailscale address) and opens the browser, then runs until interrupted.
 */
export async function runUi(args: string[], context: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      'no-open': { type: 'boolean' },
    },
  });
  const port = values.port === undefined ? DEFAULT_UI_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new CphError(`--port must be a port number, not "${String(values.port)}"`);
  }
  const host = parseUiHost(values.host ?? DEFAULT_UI_HOST);

  const server = createUiServer({ env: context.env, cwd: context.cwd, host });
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      reject(bindError(host.bind, port, error));
    });
    server.listen(port, host.bind, resolve);
  });

  const address = server.address();
  // A name such as `0` or `0x0` resolves to every interface; refuse it now that the socket says so.
  if (typeof address === 'object' && address !== null && isWildcard(address.address)) {
    await new Promise((resolve) => server.close(resolve));
    throw wildcardError(host.bind);
  }
  const actualPort = typeof address === 'object' && address !== null ? address.port : port;
  const url = `http://${host.urlHost}:${actualPort}/`;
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

/** Turns the socket's error into the sentence the human can act on. */
function bindError(address: string, port: number, error: NodeJS.ErrnoException): CphError {
  switch (error.code) {
    case 'EADDRINUSE':
      return new CphError(`port ${port} is in use; is cph ui already running? (pick another with --port)`);
    case 'EADDRNOTAVAIL':
      return new CphError(
        `cannot bind to "${address}": this machine has no such address; pass its Tailscale IP or MagicDNS name`,
      );
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return new CphError(`cannot bind to "${address}": the name does not resolve on this machine`);
    case 'EACCES':
      return new CphError(`cannot bind to "${address}": permission denied`);
    default:
      return new CphError(`cannot bind to "${address}": ${messageOf(error)}`);
  }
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
