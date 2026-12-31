import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

import type { Route } from './config.js';
import { homeDirectory } from './home.js';
import {
  addTokens,
  emptyActivity,
  hourOf,
  isResumeMessage,
  parseJsonLines,
  FinishedTracker,
  ReviewResultTracker,
  RouteDriftTracker,
  sortedTokens,
  touchActivity,
  type ActivityWindow,
  type HarnessActivity,
  type RouteDrift,
  type SavedConversation,
  type TokenBucket,
} from './transcripts.js';

/**
 * Reads what a dsh-tui Attempt left in `$DSH_HOME/sessions/`: every top-level session whose
 * `cwd` is the worktree, plus the subagent sessions attached to it through `parentSession`.
 * A session log is a `session.vN.jsonl.zstd` file holding a header line and sequenced
 * events, appended as one concatenated zstd frame per durable batch.
 *
 * Each whole session is copied into the store, so a commit matcher can read dsh's
 * `tool/call` and `tool/result` records the same way it reads Claude's transcripts.
 */

const ZSTD_MAGIC = 4247762216;
const LOG_NAME = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;

/** `DSH_HOME`, else `~/.dsh`. */
export function dshHome(env: NodeJS.ProcessEnv): string {
  const explicit = env['DSH_HOME'];
  return explicit !== undefined && explicit.trim() !== '' ? explicit : join(homeDirectory(env), '.dsh');
}

interface DshRecord {
  type: string;
  seq: number;
  time: number;
  data?: Record<string, unknown>;
}

interface SessionHeader {
  id: string;
  cwd?: string;
  parentSession?: string;
  /** When the session was created; every record in it is at or after this instant. */
  createdAt?: number;
}

interface SessionLog {
  path: string;
  header: SessionHeader;
  records: DshRecord[];
  content: string;
}

interface SessionTree {
  top: SessionLog;
  /** Every session attached to the top-level one through `parentSession`. */
  subagents: SessionLog[];
}

export function readDshActivity(window: ActivityWindow): HarnessActivity {
  const activity = emptyActivity();
  const buckets = new Map<string, TokenBucket>();
  const included = new Set<string>();
  const topLevelRecords: DshRecord[] = [];

  const inWindow = (record: DshRecord): boolean =>
    record.time >= window.from.getTime() && (window.until === null || record.time < window.until.getTime());

  for (const tree of sessionsFor(window.home, window.worktree, window.until)) {
    const topRecords = tree.top.records.filter(inWindow);
    const attached = tree.subagents.map((log) => ({ log, records: log.records.filter(inWindow) }));
    if (topRecords.length === 0 && attached.every((entry) => entry.records.length === 0)) {
      continue;
    }

    // The top-level session is the unit, so its file is copied even when only a subagent
    // has activity in the window. Subagent files are copied only when they have activity.
    pushFile(activity, included, tree.top, false);
    for (const entry of attached) {
      if (entry.records.length > 0) pushFile(activity, included, entry.log, true);
    }

    for (const record of topRecords) {
      touchActivity(activity, new Date(record.time).toISOString());
      if (isHumanMessage(record)) activity.humanTurns += 1;
      if (isCommand(record)) activity.commandTurns += 1;
    }
    for (const entry of attached) {
      for (const record of entry.records) touchActivity(activity, new Date(record.time).toISOString());
    }

    countTokens(topRecords, buckets, window.route);
    for (const entry of attached) {
      countTokens(entry.records, buckets, window.route);
    }
    topLevelRecords.push(...topRecords);
  }

  // A `/clear` or an overlapping session starts a new log, not a new Route. Feed every
  // top-level record through one tracker in time order so no change is reset or repeated.
  topLevelRecords.sort((a, b) => a.time - b.time || a.seq - b.seq);
  activity.routeDrift = driftIn(topLevelRecords, window.route);
  const reviewResult = new ReviewResultTracker();
  const finished = new FinishedTracker(activity);
  for (const record of topLevelRecords) {
    const at = new Date(record.time).toISOString();
    if (record.type === 'assistant/message') {
      reviewResult.apply(at, assistantText(record));
      finished.assistant(at, assistantText(record));
    } else if (isHumanMessage(record) || isCommand(record)) {
      finished.human(at);
    }
  }
  activity.reviewResult = reviewResult.result;
  activity.tokens = sortedTokens(buckets);
  activity.followUpTurns = Math.max(0, activity.humanTurns - 1);
  return activity;
}

/** Every top-level conversation with a message inside the window, in no particular order. */
export function dshConversations(window: Omit<ActivityWindow, 'route' | 'sessionIds'>): SavedConversation[] {
  return topLevelSessions(sessionHeaders(window.home), window.worktree, window.until).flatMap(({ path, header }) => {
    const records = readSessionLog(path)?.records ?? [];
    const times = records
      .filter((record) => record.type === 'user/message' || record.type === 'assistant/message')
      .map((record) => record.time)
      .filter((time) => time >= window.from.getTime() && (window.until === null || time < window.until.getTime()));
    if (times.length === 0) return [];
    const opening = records.find(isHumanMessage);
    return [
      {
        id: header.id,
        startedAt: new Date(header.createdAt ?? Math.min(...records.filter((record) => record.type === 'user/message').map((record) => record.time), ...times)).toISOString(),
        lastActivityAt: new Date(Math.max(...times)).toISOString(),
        opening: opening === undefined ? null : blockText(opening.data?.['content']),
        // dsh doesn't say which session a new one took over from.
        after: [],
      },
    ];
  });
}

function pushFile(
  activity: HarnessActivity,
  included: Set<string>,
  log: SessionLog,
  subagent: boolean,
): void {
  if (included.has(log.path)) return;
  included.add(log.path);
  activity.files.push({ path: log.path, content: log.content, subagent });
}

/**
 * Finds each top-level session for the worktree and the sessions attached to it, reading
 * headers only first so unrelated projects are not decompressed whole.
 */
function sessionsFor(home: string, worktree: string, until: Date | null): SessionTree[] {
  const headers = createdBefore(sessionHeaders(home), until);
  const roots = topLevelSessions(headers, worktree, until);
  if (roots.length === 0) return [];

  const children = new Map<string, HeaderEntry[]>();
  for (const entry of headers) {
    const parent = entry.header.parentSession;
    if (parent === undefined) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(entry);
    children.set(parent, siblings);
  }

  const trees: SessionTree[] = [];
  for (const root of roots) {
    const top = readSessionLog(root.path);
    if (top === null) continue;

    const ordered: HeaderEntry[] = [];
    const queue = [root];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const entry = queue.shift()!;
      if (seen.has(entry.path)) continue;
      seen.add(entry.path);
      ordered.push(entry);
      queue.push(...(children.get(entry.header.id) ?? []));
    }

    const subagents: SessionLog[] = [];
    for (const entry of ordered.slice(1)) {
      const log = readSessionLog(entry.path);
      if (log !== null) subagents.push(log);
    }
    trees.push({ top, subagents });
  }
  return trees;
}

function createdBefore(headers: readonly HeaderEntry[], until: Date | null): HeaderEntry[] {
  return headers.filter(
    ({ header }) => until === null || header.createdAt === undefined || header.createdAt < until.getTime(),
  );
}

/** The sessions started in the worktree itself, rather than by another session. */
function topLevelSessions(headers: readonly HeaderEntry[], worktree: string, until: Date | null): HeaderEntry[] {
  const target = resolve(worktree);
  return createdBefore(headers, until).filter(
    ({ header }) => header.parentSession === undefined && header.cwd !== undefined && resolve(header.cwd) === target,
  );
}

interface HeaderEntry {
  path: string;
  header: SessionHeader;
}

function sessionHeaders(home: string): HeaderEntry[] {
  const root = join(home, 'sessions');
  if (!existsSync(root)) return [];

  const entries: HeaderEntry[] = [];
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const projectDirectory = join(root, project.name);
    for (const session of readdirSync(projectDirectory, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      try {
        const path = logFileIn(join(projectDirectory, session.name));
        if (path === null) continue;
        const header = readHeader(path);
        if (header !== null) entries.push({ path, header });
      } catch {
        // A session directory that vanished or cannot be read is skipped; the sweep retries.
      }
    }
  }
  return entries;
}

/** The newest format generation in a session directory, preferring zstd on a tie. */
function logFileIn(directory: string): string | null {
  const candidates: Array<{ name: string; version: number; zstd: boolean }> = [];
  for (const name of readdirSync(directory)) {
    const match = LOG_NAME.exec(name);
    if (match === null) continue;
    candidates.push({
      name,
      version: match[1] === undefined ? 0 : Number(match[1]),
      zstd: match[2] !== undefined,
    });
  }
  candidates.sort((a, b) => b.version - a.version || Number(b.zstd) - Number(a.zstd));
  const newest = candidates[0];
  return newest === undefined ? null : join(directory, newest.name);
}

function readHeader(path: string): SessionHeader | null {
  try {
    const text = path.endsWith('.zstd') ? firstFrame(path) : readFileSync(path, 'utf8');
    return parseHeader(parseJsonLines(text.split('\n', 1)[0] ?? '')[0]);
  } catch {
    return null;
  }
}

function parseHeader(row: Record<string, unknown> | undefined): SessionHeader | null {
  if (row?.['type'] !== 'session' || typeof row['id'] !== 'string') return null;
  return {
    id: row['id'],
    cwd: typeof row['cwd'] === 'string' ? row['cwd'] : undefined,
    parentSession: typeof row['parentSession'] === 'string' ? row['parentSession'] : undefined,
    createdAt: typeof row['createdAt'] === 'number' ? row['createdAt'] : undefined,
  };
}

function firstFrame(path: string): string {
  const buffer = readFileSync(path);
  const { frames } = scanZstdFrames(buffer, 1);
  const frame = frames[0];
  return frame === undefined ? '' : zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8');
}

function readSessionLog(path: string): SessionLog | null {
  try {
    const content = path.endsWith('.zstd') ? allFrames(path) : readFileSync(path, 'utf8');
    const rows = parseJsonLines(content);
    const header = parseHeader(rows[0]);
    if (header === null) return null;
    const records: DshRecord[] = [];
    for (const row of rows.slice(1)) {
      if (typeof row['type'] !== 'string' || typeof row['seq'] !== 'number' || typeof row['time'] !== 'number') {
        continue;
      }
      records.push(row as unknown as DshRecord);
    }
    return { path, header, records, content };
  } catch {
    return null;
  }
}

function allFrames(path: string): string {
  const buffer = readFileSync(path);
  const { frames } = scanZstdFrames(buffer);
  return Buffer.concat(frames.map((frame) => zstdDecompressSync(buffer.subarray(frame.start, frame.end)))).toString(
    'utf8',
  );
}

/** A message the human sent. cph's own Resume message is logged as one, but is not. */
function isHumanMessage(record: DshRecord): boolean {
  const source = record.data?.['source'];
  return record.type === 'user/message' && sourceKind(source) === 'user' && !isResumeMessage(blockText(record.data?.['content']));
}

/** dsh logs a slash command as its own record, before any message it produces. */
function isCommand(record: DshRecord): boolean {
  const source = record.data?.['source'];
  return record.type === 'command/run' && sourceKind(source) === 'user';
}

function sourceKind(source: unknown): string | null {
  if (typeof source !== 'object' || source === null) return null;
  const kind = (source as { kind?: unknown }).kind;
  return typeof kind === 'string' ? kind : null;
}

/**
 * Token accounting for one session, in seq order so a response without a model of its own is
 * charged to the selection in force when it ran. Subagents run their own selections.
 */
function countTokens(
  records: readonly DshRecord[],
  buckets: Map<string, TokenBucket>,
  route: Pick<Route, 'model'>,
): void {
  let model = route.model;
  const seen = new Set<string>();

  for (const record of records) {
    const data = record.data;
    if (data === undefined) continue;

    if (record.type === 'model/selection') {
      if (typeof data['model'] === 'string') model = data['model'];
      continue;
    }
    if (record.type === 'request/header') {
      const config = headerConfig(data);
      if (typeof config?.['model'] === 'string') model = config['model'];
      continue;
    }
    if (record.type !== 'assistant/message') continue;

    const usage = data['usage'];
    if (typeof usage !== 'object' || usage === null) continue;
    const message = data['message'];
    const id =
      typeof message === 'object' && message !== null && typeof (message as { id?: unknown }).id === 'string'
        ? (message as { id: string }).id
        : null;
    if (id !== null) {
      if (seen.has(id)) continue;
      seen.add(id);
    }

    addTokens(buckets, hourOf(record.time), messageModel(message) ?? model, {
      inputMiss: usageNumber(usage, 'inputTokens'),
      inputHit: usageNumber(usage, 'cacheReadTokens'),
      cacheWrite: usageNumber(usage, 'cacheWriteTokens'),
      output: usageNumber(usage, 'outputTokens'),
    });
  }
}

/** The text blocks of one assistant message, joined. */
function assistantText(record: DshRecord): string {
  return blockText((record.data?.['message'] as { content?: unknown } | undefined)?.content);
}

function blockText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((block: unknown) =>
      typeof block === 'object' && block !== null && typeof (block as { text?: unknown }).text === 'string'
        ? (block as { text: string }).text
        : '',
    )
    .join('\n');
}

/** The model an assistant message names, when dsh recorded one. */
function messageModel(message: unknown): string | null {
  if (typeof message !== 'object' || message === null) return null;
  const source = (message as { source?: unknown }).source;
  if (typeof source !== 'object' || source === null) return null;
  const model = (source as { model?: unknown }).model;
  return typeof model === 'string' ? model : null;
}

function usageNumber(usage: unknown, field: string): number {
  if (typeof usage !== 'object' || usage === null) return 0;
  const value = (usage as Record<string, unknown>)[field];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function headerConfig(data: Record<string, unknown>): Record<string, unknown> | null {
  const header = data['header'];
  if (typeof header !== 'object' || header === null) return null;
  const config = (header as { config?: unknown }).config;
  return typeof config === 'object' && config !== null ? (config as Record<string, unknown>) : null;
}

/**
 * Changes in `(model, effort)` over the top-level session's selections and request headers.
 * Subagents run their own models by design, so they never count.
 */
function driftIn(records: readonly DshRecord[], route: Pick<Route, 'model' | 'effort'>): RouteDrift[] {
  const drift = new RouteDriftTracker(route);

  for (const record of records) {
    const data = record.data;
    if (data === undefined) continue;
    const at = new Date(record.time).toISOString();
    if (record.type === 'model/selection') {
      drift.apply(at, data['model'], data['reasoningEffort']);
    } else if (record.type === 'request/header' && data['reason'] === 'change') {
      const config = headerConfig(data);
      drift.apply(at, config?.['model'], config?.['reasoningEffort']);
    }
  }
  return drift.drift;
}

/**
 * Locate complete concatenated zstd frames without decompressing their blocks. An
 * incomplete final frame (a write still in progress) is left out. Ported from dsh's
 * session persistence, because Node's one-shot zstd API stops at the first frame.
 */
function scanZstdFrames(
  buffer: Buffer,
  maxFrames = Number.POSITIVE_INFINITY,
): { frames: Array<{ start: number; end: number }> } {
  const frames: Array<{ start: number; end: number }> = [];
  let offset = 0;

  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt dsh session log: invalid frame magic at byte ${offset}`);
    }
    offset += 4;
    if (offset === buffer.length) return { frames };

    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) {
      throw new Error(`corrupt dsh session log: reserved frame-header bit at byte ${offset - 1}`);
    }
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames };
    offset += remainingHeaderBytes;

    for (;;) {
      if (buffer.length - offset < 3) return { frames };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) {
        throw new Error(`corrupt dsh session log: reserved block type at byte ${offset - 3}`);
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames };
      offset += payloadBytes;
      if (lastBlock) break;
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames };
      offset += 4;
    }
    frames.push({ start, end: offset });
    if (frames.length === maxFrames) return { frames };
  }
  return { frames };
}
