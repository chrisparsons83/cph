import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { configFromEnv } from './config.js';
import { messageOf, NotFound } from './errors.js';
import { githubStatus, refreshRateLimit } from './gh.js';
import { GithubCache } from './github-cache.js';
import { MAX_IDEA_BODY_BYTES } from './idea-limits.js';
import { listInFlight, listRecent } from './in-flight.js';
import { listProjects, type Project } from './orca.js';
import { quotaReadout, readSamples } from './quota.js';
import { readReport } from './report.js';
import { readRevision } from './revision.js';
import { parseWindowDays } from './report-format.js';
import { EventStore } from './store.js';
import {
  boardForPage,
  issueContentForPage,
  refreshFromPage,
  removeWorktreeFromPage,
  scoreFromPage,
  ticketForPage,
} from './ui-board.js';
import { endFromPage, escalateFromPage, markFromPage } from './ui-end.js';
import { gradeFromPage, gradingStatus } from './ui-grade.js';
import { DEFAULT_UI_HOST, parseUiHost, type UiHost } from './ui-host.js';
import { ideaFromPage } from './ui-idea.js';
import { versionStatus } from './ui-update.js';
import { BadRequest, type Context, launchFromPage, launchPlanningFromPage, launchReviewFromPage, resumeFromPage, readPick, readReviewPick } from './ui-launch.js';
import { retroFromPage, ruleFromPage, skipRetroFromPage } from './ui-needs.js';
import { prsForPage, refreshPrsFromPage, removeWalkthroughWorktreeFromPage, walkthroughFromPage } from './ui-prs.js';

/** Where `vite build` puts the front end, next to the compiled server. */
const WEB_ROOT = fileURLToPath(new URL('./web/', import.meta.url));

export interface UiServerOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** The address the server was bound to; loopback is always allowed as well. */
  host?: UiHost;
  /** In dev, Vite serves the page from source instead of `dist/web`, with hot reload. */
  devPage?: (request: IncomingMessage, response: ServerResponse) => void;
  /**
   * Reads the built page into memory once, at start. A supervised server sets it, so the
   * `pnpm build` that runs under it before a restart, or fails, can't change what it serves.
   */
  pinPage?: boolean;
  /** What the server has read from GitHub. The servers of one `cph ui` share one; left out, this one has its own. */
  cache?: GithubCache;
}

/** The order both Project dropdowns list them in: by name ignoring case, then by `owner/repo`. */
function projectOrder(left: Project, right: Project): number {
  return left.name.toLowerCase().localeCompare(right.name.toLowerCase()) || left.repo.localeCompare(right.repo);
}

type ApiHandler = (url: URL) => unknown;
type ActionHandler = (body: unknown) => unknown;

/** Most requests are tiny; anything bigger is not from the page. */
const MAX_BODY_BYTES = 64 * 1024;

/** The actions that carry more than that. */
const BODY_LIMITS: Record<string, number> = { '/api/idea': MAX_IDEA_BODY_BYTES };

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

/**
 * The page server: the built front end plus a small JSON API, read with GET and acted on with
 * POST. Every request reads Orca, `gh` and the store afresh; the only state it holds is which
 * grading run it has going.
 */
export function createUiServer(options: UiServerOptions): Server {
  const { env } = options;
  const page = options.pinPage === true && options.devPage === undefined ? pinnedPage() : diskPage(WEB_ROOT);
  // A Refresh can remove the worktree `cph ui` was started from, moving cph to the main worktree.
  const here = (): string => (existsSync(options.cwd) ? options.cwd : process.cwd());
  const cache = options.cache ?? new GithubCache();
  const context = (): Context => ({ env, cwd: here(), cache });
  const allowedHost = (options.host ?? parseUiHost(DEFAULT_UI_HOST)).headerName;

  const api: Record<string, ApiHandler> = {
    '/api/projects': () => ({ projects: listProjects(env, here()).sort(projectOrder) }),
    '/api/in-flight': () => ({ attempts: listInFlight(new EventStore({ env }), configFromEnv(env), env) }),
    '/api/changes': () => ({ revision: readRevision(new EventStore({ env }), env) }),
    '/api/recent': () => ({ attempts: listRecent(new EventStore({ env }), configFromEnv(env)) }),
    '/api/board': (url) => boardForPage(url, context()),
    '/api/ticket': (url) => ticketForPage(url, context()),
    '/api/ticket/issue': (url) => issueContentForPage(url, context()),
    '/api/prs': () => prsForPage(context()),
    '/api/report': (url) => {
      const days = parseWindowDays(url.searchParams.get('days'));
      if (days === null) {
        throw new BadRequest('?days= must be a positive number');
      }
      return readReport(env, days, new Date(), here());
    },
    // Null readout: no samples, so the page hides its quota readout.
    '/api/quota': () => ({
      readout: quotaReadout(readSamples(new EventStore({ env })), configFromEnv(env).headroom, new Date()),
    }),
    // cph's own `gh` calls this hour, GitHub's budget as last read, and whether cph is holding off GitHub.
    '/api/github': () => {
      refreshRateLimit(env, here());
      return githubStatus(env);
    },
    '/api/grading': () => gradingStatus(),
    '/api/version': () => versionStatus(),
    '/api/pick': (url) => readPick(url, context()),
    '/api/review-pick': (url) => readReviewPick(url, context()),
  };
  const actions: Record<string, ActionHandler> = {
    '/api/board/refresh': (body) => refreshFromPage(body, context()),
    '/api/worktree/remove': (body) => removeWorktreeFromPage(body, context()),
    '/api/launch': (body) => launchFromPage(body, context()),
    '/api/score': (body) => scoreFromPage(body, context()),
    '/api/review': (body) => launchReviewFromPage(body, context()),
    '/api/resume': (body) => resumeFromPage(body, context()),
    '/api/planning': (body) => launchPlanningFromPage(body, context()),
    '/api/idea': (body) => ideaFromPage(body, context()),
    '/api/end': (body) => endFromPage(body, context()),
    '/api/escalate': (body) => escalateFromPage(body, context()),
    '/api/mark': (body) => markFromPage(body, context()),
    '/api/grade': (body) => gradeFromPage(body, context()),
    '/api/ruling': (body) => ruleFromPage(body, context()),
    '/api/retro': (body) => retroFromPage(body, context()),
    '/api/retro/skip': (body) => skipRetroFromPage(body, context()),
    '/api/prs/refresh': (body) => refreshPrsFromPage(body, context()),
    '/api/prs/review': (body) => walkthroughFromPage(body, context()),
    '/api/prs/worktree/remove': (body) => removeWalkthroughWorktreeFromPage(body, context()),
  };

  return createServer((request, response) => {
    // Only this machine's own pages may talk to the server: a foreign Host header means DNS
    // rebinding, so it is refused even though the socket is loopback-only by default. When the
    // human opens a Tailscale address with --host, exactly that Host is allowed as well.
    if (!isAllowedHost(request.headers.host, allowedHost)) {
      sendJson(response, 403, { error: 'cph ui only answers requests for localhost or the host it was started with' });
      return;
    }
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.method === 'POST') {
      void handleAction(actions[url.pathname], url, request, response);
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      sendJson(response, 405, { error: `${String(request.method)} is not allowed` });
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      const handler = api[url.pathname];
      if (handler === undefined) {
        sendJson(response, 404, { error: `no API at ${url.pathname}` });
        return;
      }
      try {
        sendJson(response, 200, handler(url));
      } catch (error) {
        sendError(response, error);
      }
      return;
    }

    if (options.devPage !== undefined) {
      options.devPage(request, response);
      return;
    }
    serveStatic(page, url.pathname, request, response);
  });
}

/**
 * A POST from the page. A cross-site form can't send `application/json` without a CORS
 * preflight this server never grants, and a browser names the page it came from in `Origin`,
 * so both are checked before anything runs.
 */
async function handleAction(
  handler: ActionHandler | undefined,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (handler === undefined) {
    sendJson(response, 404, { error: `no action at ${url.pathname}` });
    return;
  }
  const origin = request.headers.origin;
  if (origin !== undefined && !isLocalOrigin(origin, request.headers.host)) {
    sendJson(response, 403, { error: 'cph ui only takes actions from its own page' });
    return;
  }
  if (!/^application\/json(;|$)/i.test(request.headers['content-type'] ?? '')) {
    sendJson(response, 415, { error: 'send the action as application/json' });
    return;
  }

  let body: unknown;
  try {
    body = JSON.parse(await readBody(request, BODY_LIMITS[url.pathname] ?? MAX_BODY_BYTES));
  } catch (error) {
    sendJson(response, 400, { error: `the action is not valid JSON: ${messageOf(error)}` });
    return;
  }
  try {
    sendJson(response, 200, handler(body));
  } catch (error) {
    sendError(response, error);
  }
}

async function readBody(request: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) {
      throw new Error('the action is too large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isLocalOrigin(origin: string, host: string | undefined): boolean {
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function sendError(response: ServerResponse, error: unknown): void {
  const status = error instanceof BadRequest ? 400 : error instanceof NotFound ? 404 : 502;
  sendJson(response, status, { error: messageOf(error) });
}

/** Where the built front end's files come from: `dist/web` on disk, or a copy held in memory. */
interface WebPage {
  root: string;
  /** The file's bytes, or null when there is no such built file. */
  read(path: string): Buffer | null;
}

function diskPage(root: string): WebPage {
  return { root, read: (path) => (isFile(path) ? readFileSync(path) : null) };
}

let pinned: WebPage | undefined;

/** `dist/web` as it was when this server started, shared by the localhost and Tailscale servers. */
function pinnedPage(): WebPage {
  if (pinned === undefined) {
    const files = new Map<string, Buffer>();
    if (existsSync(WEB_ROOT)) {
      for (const name of readdirSync(WEB_ROOT, { recursive: true, encoding: 'utf8' })) {
        const path = join(WEB_ROOT, name);
        if (isFile(path)) files.set(path, readFileSync(path));
      }
    }
    pinned = { root: WEB_ROOT, read: (path) => files.get(path) ?? null };
  }
  return pinned;
}

function serveStatic(page: WebPage, pathname: string, request: IncomingMessage, response: ServerResponse): void {
  const { root } = page;
  const index = page.read(join(root, 'index.html'));
  if (index === null) {
    response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('The cph front end is not built; run `pnpm build`.\n');
    return;
  }

  // Anything that isn't a built file is a front-end route, so it gets the page itself.
  let file = join(root, 'index.html');
  let body = index;
  const candidate = normalize(join(root, safeDecode(pathname)));
  if (candidate.startsWith(root.endsWith(sep) ? root : root + sep)) {
    const found = page.read(candidate);
    if (found !== null) {
      file = candidate;
      body = found;
    }
  }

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

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/** The name in a `Host` header, without a port or the brackets around an IPv6 literal. */
function hostName(header: string | undefined): string | null {
  if (header === undefined) {
    return null;
  }
  try {
    const name = new URL(`http://${header}`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return name.endsWith('.') ? name.slice(0, -1) : name;
  } catch {
    return null;
  }
}

function isAllowedHost(header: string | undefined, configuredName: string): boolean {
  const name = hostName(header);
  return name !== null && (LOOPBACK_HOSTS.has(name) || name === configuredName);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(text);
}
