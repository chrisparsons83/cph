import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { configFromEnv } from './config.js';
import { CphError, messageOf } from './errors.js';
import { listInFlight } from './in-flight.js';
import { readIssueGroups } from './issues.js';
import { isRepoSlug, listProjects } from './orca.js';
import { EventStore } from './store.js';

/** Where `vite build` puts the front end, next to the compiled server. */
const WEB_ROOT = fileURLToPath(new URL('./web/', import.meta.url));

export interface UiServerOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
}

type ApiHandler = (url: URL) => unknown;

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

/**
 * The page server: the built front end plus a small read-only JSON API. It holds no state of
 * its own; every request reads Orca, `gh` and the store afresh.
 */
export function createUiServer(options: UiServerOptions): Server {
  const { env, cwd } = options;

  const api: Record<string, ApiHandler> = {
    '/api/projects': () => ({ projects: listProjects(env, cwd) }),
    '/api/in-flight': () => ({ attempts: listInFlight(new EventStore({ env })) }),
    '/api/issues': (url) => {
      const repo = url.searchParams.get('repo') ?? '';
      if (!isRepoSlug(repo)) {
        throw new BadRequest('?repo= must be a GitHub owner/repo');
      }
      return readIssueGroups(repo, configFromEnv(env), env, cwd);
    },
  };

  return createServer((request, response) => {
    // Only this machine's own pages may talk to the server: a foreign Host header means DNS
    // rebinding, so it is refused even though the socket is loopback-only.
    if (!isLocalHost(request.headers.host)) {
      sendJson(response, 403, { error: 'cph ui only answers requests for localhost' });
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      sendJson(response, 405, { error: `${String(request.method)} is not allowed` });
      return;
    }

    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      const handler = api[url.pathname];
      if (handler === undefined) {
        sendJson(response, 404, { error: `no API at ${url.pathname}` });
        return;
      }
      try {
        sendJson(response, 200, handler(url));
      } catch (error) {
        const status = error instanceof BadRequest ? 400 : 502;
        sendJson(response, status, { error: messageOf(error) });
      }
      return;
    }

    serveStatic(WEB_ROOT, url.pathname, request, response);
  });
}

/** A request the API can't answer as asked, reported as a 400. */
export class BadRequest extends CphError {}

function serveStatic(root: string, pathname: string, request: IncomingMessage, response: ServerResponse): void {
  const index = join(root, 'index.html');
  if (!existsSync(index)) {
    response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('The cph front end is not built; run `pnpm build`.\n');
    return;
  }

  // Anything that isn't a built file is a front-end route, so it gets the page itself.
  let file = index;
  const candidate = normalize(join(root, safeDecode(pathname)));
  if (candidate.startsWith(root.endsWith(sep) ? root : root + sep) && isFile(candidate)) {
    file = candidate;
  }

  const body = readFileSync(file);
  response.writeHead(200, {
    'content-type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream',
    'content-length': body.length,
  });
  response.end(request.method === 'HEAD' ? undefined : body);
}

function safeDecode(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return '/';
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isLocalHost(host: string | undefined): boolean {
  if (host === undefined) {
    return false;
  }
  const name = host.replace(/:\d+$/, '');
  return name === 'localhost' || name === '127.0.0.1' || name === '[::1]';
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(text);
}
