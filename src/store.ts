import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { CphError } from './errors.js';
import { homeDirectory } from './home.js';

/** Version of the on-disk event schema, independent of the Ladder config version. */
export const EVENT_SCHEMA_VERSION = 1;

/** Marks the line before it as damaged by a crash, which is what lets a reader skip that line. */
const DAMAGE_MARKER = 'store.damaged';

export interface StoredEvent {
  v: number;
  id: string;
  ts: string;
  type: string;
  [field: string]: unknown;
}

export interface StorePaths {
  home: string;
  events: string;
  quota: string;
  blobs: string;
  pending: string;
}

export interface EventStoreOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/**
 * `$CPH_HOME`, then `$XDG_DATA_HOME/cph`, then `~/.local/share/cph`. A leading `~/`
 * is expanded so a hand-set `CPH_HOME` behaves like a shell path.
 */
export function resolveCphHome(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = nonEmpty(env['CPH_HOME']);
  if (explicit) {
    return expandHome(explicit, env);
  }

  const xdg = nonEmpty(env['XDG_DATA_HOME']);
  if (xdg) {
    return join(expandHome(xdg, env), 'cph');
  }

  return join(homeDirectory(env), '.local', 'share', 'cph');
}

export function storePaths(home = resolveCphHome()): StorePaths {
  return {
    home,
    events: join(home, 'events.jsonl'),
    quota: join(home, 'quota.jsonl'),
    blobs: join(home, 'blobs'),
    pending: join(home, 'pending'),
  };
}

export function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * The append-only store at `$CPH_HOME`: `events.jsonl`, `quota.jsonl` and content-addressed,
 * zstd-compressed `blobs/`. Nothing is ever rewritten, except a blob a crash left empty.
 */
export class EventStore {
  readonly paths: StorePaths;

  constructor(options: EventStoreOptions = {}) {
    this.paths = storePaths(options.home ?? resolveCphHome(options.env));
  }

  /** Adds the event, first marking a final line a crash left incomplete. */
  append(event: { type: string }): StoredEvent {
    const stored = stamp(event);
    this.ensureDirectory(this.paths.home);
    const log = this.readLog();
    let text = `${JSON.stringify(stored)}\n`;
    if (!endsComplete(log)) {
      // One write, so another process appending at the same time cannot split the marker from the damage.
      const newline = log.endsWith('\n') ? '' : '\n';
      text = `${newline}${JSON.stringify(stamp({ type: DAMAGE_MARKER }))}\n${text}`;
    }
    appendFileSync(this.paths.events, text, { mode: 0o600, flush: true });
    return stored;
  }

  /**
   * Stores UTF-8 text under its SHA-256 and returns the hash. Identical text is stored once, and
   * again only over an empty file, which is what a crash leaves.
   */
  putBlob(content: string): string {
    const hash = sha256(content);
    const target = this.blobPath(hash);
    if ((statSync(target, { throwIfNoEntry: false })?.size ?? 0) > 0) {
      return hash;
    }

    this.ensureDirectory(this.paths.blobs);
    writeAtomically(target, zstdCompressSync(Buffer.from(content, 'utf8')));
    return hash;
  }

  readBlob(hash: string): string {
    return zstdDecompressSync(readFileSync(this.blobPath(hash))).toString('utf8');
  }

  blobPath(hash: string): string {
    return join(this.paths.blobs, `${hash}.zst`);
  }

  /**
   * A line that isn't valid JSON is skipped when it is the final one, or a `store.damaged` event
   * directly follows it: a crash left it. Any other throws, naming the line.
   */
  readEvents(): StoredEvent[] {
    const events: StoredEvent[] = [];
    /** The line that didn't parse, until the next non-blank line says whether it may be skipped. */
    let damagedLine: number | null = null;
    for (const [index, line] of this.readLog().split('\n').entries()) {
      if (isBlank(line)) continue;
      const event = parseEvent(line);
      if (damagedLine !== null && event?.type !== DAMAGE_MARKER) {
        throw new CphError(`events.jsonl line ${damagedLine} is not valid JSON`);
      }
      damagedLine = event === null ? index + 1 : null;
      if (event !== null) {
        events.push(event);
      }
    }
    if (damagedLine !== null) {
      this.warnOfDamage(damagedLine);
    }
    return events;
  }

  private readLog(): string {
    return existsSync(this.paths.events) ? readFileSync(this.paths.events, 'utf8') : '';
  }

  private warnOfDamage(line: number): void {
    if (warnedLogs.has(this.paths.events)) return;
    warnedLogs.add(this.paths.events);
    process.stderr.write(`cph: events.jsonl line ${line} is damaged, likely by a crash mid-write; skipped it\n`);
  }

  private ensureDirectory(path: string): void {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    try {
      accessSync(path, constants.R_OK | constants.W_OK);
    } catch {
      throw new CphError(`store directory ${path} is not writable`);
    }
  }
}

/** The logs this process has already warned about. */
const warnedLogs = new Set<string>();

/** Syncs a temporary file, then renames it over `target`, so a crash can't leave `target` half written. */
export function writeAtomically(target: string, data: string | Buffer): void {
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(temporary, data, { mode: 0o600, flush: true });
  renameSync(temporary, target);
}

/** `writeAtomically`, unless `target` already exists: then it is left as it is, and false returned. */
export function createAtomically(target: string, data: string | Buffer): boolean {
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(temporary, data, { mode: 0o600, flush: true });
  try {
    linkSync(temporary, target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return false;
  } finally {
    unlinkSync(temporary);
  }
}

function stamp(event: { type: string }): StoredEvent {
  return {
    ...(event as Record<string, unknown>),
    type: event.type,
    v: EVENT_SCHEMA_VERSION,
    id: `evt_${randomUUID()}`,
    ts: new Date().toISOString(),
  };
}

function isBlank(line: string): boolean {
  return line.trim() === '';
}

/** Whether another line can go straight onto the log: it is empty, or ends in valid JSON and a newline. */
function endsComplete(log: string): boolean {
  if (log === '') return true;
  const last = log.split('\n').findLast((line) => !isBlank(line));
  return log.endsWith('\n') && (last === undefined || parseEvent(last) !== null);
}

/** Null when the line isn't valid JSON. */
function parseEvent(line: string): StoredEvent | null {
  try {
    return JSON.parse(line) as StoredEvent;
  } catch {
    return null;
  }
}

function nonEmpty(value: string | undefined): string | null {
  return value !== undefined && value.trim() !== '' ? value : null;
}

function expandHome(path: string, env: NodeJS.ProcessEnv): string {
  if (path === '~') {
    return homeDirectory(env);
  }
  if (path.startsWith('~/')) {
    return join(homeDirectory(env), path.slice(2));
  }
  return isAbsolute(path) ? path : resolve(path);
}
