import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CphError } from './errors.js';
import { captureCommand, type CommandOptions, type CommandResult } from './exec.js';
import { record } from './json.js';
import { resolveCphHome } from './store.js';

/**
 * The one door to GitHub. Every `gh` invocation in cph goes through here, so each is counted,
 * and so that once GitHub says to stop (a rate limit, primary or secondary) nothing is asked
 * again until it says to resume. `cph ui` and its watcher child process share the count and the
 * pause through one small state file in the cph home.
 */

/** Where the state lives, under the cph home. */
export const GITHUB_STATE_FILE = 'github.json';

/** How long to wait after a secondary limit, which names no reset time. GitHub asks for at least a minute. */
const SECONDARY_WAIT_MS = 60_000;
/** How long to wait after a primary limit whose reset time could not be read. */
const UNKNOWN_RESET_WAIT_MS = 5 * 60_000;
/** GitHub's own `remaining` is read at most this often. */
const RATE_LIMIT_READ_MS = 60_000;
const HOUR_MS = 60 * 60 * 1000;

const LOCK_WAIT_MS = 3_000;
const LOCK_STALE_MS = 5_000;

export interface GhOptions extends CommandOptions {
  /** A call that never reaches GitHub (`gh --version`): it is neither counted nor held back. */
  local?: boolean;
}

/** What `gh` last said about the GraphQL budget. */
export interface GithubRateLimit {
  remaining: number;
  limit: number;
  /** When the budget resets, as an ISO time. */
  resetAt: string;
  /** When cph read it, as an ISO time. */
  checkedAt: string;
}

interface GithubState {
  /** The start of the hour `calls` counts, as an ISO time. */
  hour: string;
  calls: number;
  rateLimit: GithubRateLimit | null;
  /** When cph last asked for the budget, answered or not, as an ISO time. */
  budgetAskedAt: string | null;
  /** An ISO time before which no call is made; null when nothing is blocked. */
  blockedUntil: string | null;
}

/** What the page's header shows. */
export interface GithubStatus {
  /** cph's own `gh` calls in the current hour. */
  calls: number;
  /** GitHub's last known GraphQL budget; null before it has been read. */
  remaining: number | null;
  limit: number | null;
  resetAt: string | null;
  /** While set, cph makes no `gh` calls until then. */
  blockedUntil: string | null;
}

/** GitHub refused for now: the message names when it can be asked again. */
export class GithubRateLimited extends CphError {
  override name = 'GithubRateLimited';
  constructor(readonly until: Date) {
    super(`GitHub rate limit, back at ${clockTime(until)}`);
  }
}

/** Runs `gh`, throwing when it exits non-zero. */
export function runGh(args: readonly string[], options: GhOptions = {}): CommandResult {
  const result = invoke(args, options);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    const suffix = detail === '' ? '' : `: ${detail.split('\n', 1)[0]?.trim() ?? ''}`;
    throw new CphError(`gh ${args.join(' ')} failed (exit ${String(result.status)})${suffix}`);
  }
  return result;
}

/** Runs `gh`, answering null when it exits non-zero or GitHub is being left alone. */
export function tryRunGh(args: readonly string[], options: GhOptions = {}): CommandResult | null {
  try {
    return runGh(args, options);
  } catch {
    return null;
  }
}

/** Runs `gh` and hands back what it printed even when it exits non-zero. A rate limit still throws. */
export function captureGh(args: readonly string[], options: GhOptions = {}): CommandResult {
  return invoke(args, options);
}

/** The time cph is holding off GitHub until, or null when it isn't. */
export function blockedUntil(env: NodeJS.ProcessEnv, now = Date.now()): Date | null {
  const until = readState(env).blockedUntil;
  const time = until === null ? NaN : Date.parse(until);
  return Number.isFinite(time) && time > now ? new Date(time) : null;
}

/** Throws the "GitHub rate limit, back at HH:MM" error while cph is holding off GitHub. */
export function assertGithubOpen(env: NodeJS.ProcessEnv, now = Date.now()): void {
  const until = blockedUntil(env, now);
  if (until !== null) {
    throw new GithubRateLimited(until);
  }
}

/** The numbers the page's header shows, read from the shared state file. */
export function githubStatus(env: NodeJS.ProcessEnv, now = Date.now()): GithubStatus {
  const state = readState(env);
  const current = state.hour === hourStart(now);
  const until = blockedUntil(env, now);
  return {
    calls: current ? state.calls : 0,
    remaining: state.rateLimit?.remaining ?? null,
    limit: state.rateLimit?.limit ?? null,
    resetAt: state.rateLimit?.resetAt ?? null,
    blockedUntil: until === null ? null : until.toISOString(),
  };
}

/**
 * Reads GitHub's GraphQL budget with the `rateLimit` query, which costs nothing, unless it was
 * asked for in the last minute (answered or not) or cph is holding off GitHub. A failure leaves
 * the last reading.
 */
export function refreshRateLimit(env: NodeJS.ProcessEnv, cwd: string, now = Date.now()): void {
  const asked = readState(env).budgetAskedAt;
  if (asked !== null && now - Date.parse(asked) < RATE_LIMIT_READ_MS) {
    return;
  }
  if (blockedUntil(env, now) !== null) {
    return;
  }
  try {
    readRateLimit(env, cwd);
  } catch {
    // The meter just keeps its last reading.
  }
}

const RATE_LIMIT_QUERY = 'query { rateLimit { limit remaining resetAt } }';

/** One `rateLimit` read, kept in the state file. It runs even while blocked, to learn when the block ends. */
function readRateLimit(env: NodeJS.ProcessEnv, cwd: string): GithubRateLimit | null {
  noteCall(env, (state) => {
    state.budgetAskedAt = new Date().toISOString();
  });
  const result = captureCommand('gh', ['api', 'graphql', '-f', `query=${RATE_LIMIT_QUERY}`], { cwd, env, timeoutMs: 30_000 });
  if (result.status !== 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  const reading = parseRateLimit({
    ...record(record(record(parsed)['data'])['rateLimit']),
    checkedAt: new Date().toISOString(),
  });
  if (reading === null) {
    return null;
  }
  updateState(env, (state) => {
    state.rateLimit = reading;
  });
  return reading;
}

/** Counts the call, refuses it while blocked, and turns a rate-limit answer into a block. */
function invoke(args: readonly string[], options: GhOptions): CommandResult {
  const env = options.env ?? process.env;
  if (options.local !== true) {
    assertGithubOpen(env);
    noteCall(env);
  }
  const result = captureCommand('gh', args, options);
  if (options.local !== true && result.status !== 0 && isRateLimited(result)) {
    throw new GithubRateLimited(recordBlock(env, options.cwd ?? process.cwd(), result));
  }
  return result;
}

/** Whether `gh` failed because GitHub's rate limit (primary or secondary) said so. */
function isRateLimited(result: CommandResult): boolean {
  return (
    /rate limit (?:already )?exceeded|secondary rate limit|abuse detection|rate limited/i.test(result.stderr) ||
    /"type"\s*:\s*"RATE_LIMITED"/.test(result.stdout)
  );
}

/** Blocks until GitHub's reset time, or for a short wait when it names none; returns when the block ends. */
function recordBlock(env: NodeJS.ProcessEnv, cwd: string, result: CommandResult): Date {
  const secondary = /secondary|abuse/i.test(result.stderr);
  let until: number | null = null;
  if (!secondary) {
    // A primary limit resets at a known time, which the free `rateLimit` query gives.
    try {
      const reading = readRateLimit(env, cwd);
      if (reading !== null && reading.remaining <= 0 && Date.parse(reading.resetAt) > Date.now()) {
        until = Date.parse(reading.resetAt);
      }
    } catch {
      // Falls back to the short wait.
    }
  }
  const blocked = until ?? Date.now() + (secondary ? SECONDARY_WAIT_MS : UNKNOWN_RESET_WAIT_MS);
  let latest = blocked;
  updateState(env, (state) => {
    const existing = state.blockedUntil === null ? NaN : Date.parse(state.blockedUntil);
    latest = Number.isFinite(existing) && existing > blocked ? existing : blocked;
    state.blockedUntil = new Date(latest).toISOString();
  });
  return new Date(latest);
}

/** Counts one call, with whatever else that call changes in the same write. */
function noteCall(env: NodeJS.ProcessEnv, also: (state: GithubState) => void = () => undefined): void {
  updateState(env, (state) => {
    const hour = hourStart(Date.now());
    if (state.hour !== hour) {
      state.hour = hour;
      state.calls = 0;
    }
    state.calls += 1;
    also(state);
  });
}

function hourStart(now: number): string {
  return new Date(Math.floor(now / HOUR_MS) * HOUR_MS).toISOString();
}

function clockTime(time: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

function emptyState(): GithubState {
  return { hour: hourStart(Date.now()), calls: 0, rateLimit: null, budgetAskedAt: null, blockedUntil: null };
}

function statePath(env: NodeJS.ProcessEnv): string {
  return join(resolveCphHome(env), GITHUB_STATE_FILE);
}

function readState(env: NodeJS.ProcessEnv): GithubState {
  try {
    const parsed = record(JSON.parse(readFileSync(statePath(env), 'utf8')));
    return {
      hour: typeof parsed['hour'] === 'string' ? parsed['hour'] : '',
      calls: typeof parsed['calls'] === 'number' ? parsed['calls'] : 0,
      rateLimit: parseRateLimit(record(parsed['rateLimit'])),
      budgetAskedAt: typeof parsed['budgetAskedAt'] === 'string' ? parsed['budgetAskedAt'] : null,
      blockedUntil: typeof parsed['blockedUntil'] === 'string' ? parsed['blockedUntil'] : null,
    };
  } catch {
    return emptyState();
  }
}

/** A budget reading, or null when any of its fields is missing or the wrong type. */
function parseRateLimit(budget: Record<string, unknown>): GithubRateLimit | null {
  const { remaining, limit, resetAt, checkedAt } = budget;
  const valid =
    typeof remaining === 'number' &&
    typeof limit === 'number' &&
    typeof resetAt === 'string' &&
    typeof checkedAt === 'string';
  return valid ? { remaining, limit, resetAt, checkedAt } : null;
}

/**
 * Changes the state under a lock, so the UI process and its watcher child can both write at once.
 * Bookkeeping never stops a `gh` call: a home that can't be written to just goes uncounted.
 */
function updateState(env: NodeJS.ProcessEnv, change: (state: GithubState) => void): void {
  const path = statePath(env);
  const lock = `${path}.lock`;
  try {
    mkdirSync(resolveCphHome(env), { recursive: true });
    if (!acquire(lock)) {
      return;
    }
    try {
      const state = readState(env);
      change(state);
      const temporary = `${path}.${String(process.pid)}.tmp`;
      writeFileSync(temporary, JSON.stringify(state));
      renameSync(temporary, path);
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  } catch {
    // See above.
  }
}

/**
 * Takes the lock directory, waiting for another process's and stealing one left by a process that
 * died. A holder keeps it for one small write, so one still held at the deadline is taken over
 * rather than losing this write (a call count, or worse a rate-limit block).
 */
function acquire(lock: string): boolean {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lock);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        return false;
      }
    }
    try {
      if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
    } catch {
      // Gone already: try again.
    }
    if (Date.now() > deadline) {
      rmSync(lock, { recursive: true, force: true });
      try {
        mkdirSync(lock);
        return true;
      } catch {
        return false;
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}
