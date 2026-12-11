import { spawn } from 'node:child_process';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import type { ViteDevServer } from 'vite';

import type { CommandContext } from './end-commands.js';
import { CphError, messageOf } from './errors.js';
import { GithubCache } from './github-cache.js';
import { DEFAULT_UI_HOST, isWildcard, parseUiHost, wildcardError } from './ui-host.js';
import { createUiServer, type UiServerOptions } from './ui-server.js';
import { watchInFlight } from './ui-watch.js';
import { attachedHead, CHECKOUT, superviseUi } from './ui-supervisor.js';
import { adoptSupervision, reportListening } from './ui-update.js';

export const DEFAULT_UI_PORT = 4747;

/**
 * `cph ui [--port N] [--host ADDRESS] [--no-open] [--dev]`: serves the page on localhost (and on
 * the given Tailscale address as well) and opens the browser, then runs until interrupted. In
 * dev, Vite serves `web/` through the same server, so changes hot-reload without a build.
 *
 * Built, from a checkout on a branch, it supervises the server as a child instead, rebuilding
 * and restarting it whenever the checkout's HEAD moves to a new commit.
 */
export async function runUi(args: string[], context: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      'no-open': { type: 'boolean' },
      dev: { type: 'boolean' },
    },
  });
  const port = values.port === undefined ? DEFAULT_UI_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new CphError(`--port must be a port number, not "${String(values.port)}"`);
  }
  const host = parseUiHost(values.host ?? DEFAULT_UI_HOST);
  const supervised = adoptSupervision(context.env);
  if (values.dev !== true && !supervised) {
    const head = attachedHead(CHECKOUT, context.env);
    if (head !== null) {
      const serverArgs = values.host === undefined ? [] : ['--host', values.host];
      return superviseUi({ serverArgs, port, open: values['no-open'] !== true, head }, context);
    }
  }

  let vite: ViteDevServer | undefined;
  const devPage: UiServerOptions['devPage'] =
    values.dev === true
      ? (request, response) => {
          if (vite === undefined) {
            response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
            response.end('The Vite dev server is still starting; reload shortly.\n');
            return;
          }
          vite.middlewares(request, response, () => {
            response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
            response.end('Not found.\n');
          });
        }
      : undefined;
  const options: UiServerOptions = {
    env: context.env,
    cwd: context.cwd,
    host,
    // Both servers (loopback and the phone's address) answer from what one cache has read.
    cache: new GithubCache(),
    pinPage: supervised,
    ...(devPage === undefined ? {} : { devPage }),
  };
  const server = createUiServer(options);
  if (values.dev === true) {
    try {
      const { createServer } = await import('vite');
      vite = await createServer({
        configFile: fileURLToPath(new URL('../web/vite.config.ts', import.meta.url)),
        server: { middlewareMode: true, allowedHosts: true, ws: { server } },
        appType: 'spa',
      });
    } catch (error) {
      throw new CphError(`cph ui --dev could not start Vite; run pnpm install in the cph checkout: ${messageOf(error)}`);
    }
  }
  const bound = await listen(server, port, host.bind);
  // A name such as `0` or `0x0` resolves to every interface; refuse it now that the socket says so.
  if (isWildcard(bound.address)) {
    await close(server);
    throw wildcardError(host.bind);
  }
  const url = `http://${host.urlHost}:${bound.port}/`;
  const servers = [server];
  let localUrl = url;
  // The phone's address isn't one this machine's own browser can always reach (WSL's mirrored
  // networking only forwards loopback from Windows), so loopback keeps serving alongside it.
  if (!isLoopback(bound.address)) {
    const local = createUiServer(options);
    try {
      await listen(local, bound.port, DEFAULT_UI_HOST);
    } catch (error) {
      await close(server);
      throw error;
    }
    servers.push(local);
    localUrl = `http://${DEFAULT_UI_HOST}:${bound.port}/`;
  }
  context.stdout.write(
    localUrl === url
      ? `cph ui: ${url} (Ctrl-C to stop)\n`
      : `cph ui: ${url} for the phone, ${localUrl} on this machine (Ctrl-C to stop)\n`,
  );
  reportListening(bound.port, localUrl);
  // One loop for both servers: they share the store.
  const stopWatching = watchInFlight(context.env, context.stderr);
  if (values['no-open'] !== true) {
    openBrowser(localUrl, context.env);
  }

  await new Promise<void>((resolve) => {
    const stop = (): void => {
      stopWatching();
      void Promise.all([vite?.close(), ...servers.map(close)]).then(() => resolve());
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    // A supervisor that dies without stopping its server leaves it nothing to answer to.
    if (supervised) {
      process.once('disconnect', stop);
    }
  });
  return 0;
}

/** Listens on one address, resolving with what the socket actually bound. */
async function listen(server: Server, port: number, bind: string): Promise<AddressInfo> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      reject(bindError(bind, port, error));
    });
    server.listen(port, bind, resolve);
  });
  return server.address() as AddressInfo;
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

/** Whether a bound address is this machine's own loopback. */
function isLoopback(address: string): boolean {
  return address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.');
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
