import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { Route } from './config.js';
import { homeDirectory } from './home.js';

/**
 * Reads what a Claude Code Attempt left in `<config>/projects/<worktree folder>/`: every
 * top-level session file (a `/clear` starts a new one) and its subagent files. Only records
 * inside the Attempt's time window count.
 */

export interface TranscriptFile {
  path: string;
  content: string;
  /** A subagent session, kept in `<session>/subagents/`. */
  subagent: boolean;
}

export interface ClaudeActivity {
  /** Every file with activity inside the window, top-level sessions first. */
  files: TranscriptFile[];
  startedAt: string | null;
  lastActivityAt: string | null;
  humanTurns: number;
  commandTurns: number;
  followUpTurns: number;
  /** Per hour and model, oldest hour first, each response counted once by `message.id`. */
  tokens: TokenBucket[];
  /**
   * Claude Code's own running `totalCostUSD`: the last one in each session file with activity in
   * the window, summed. It is whole-session, so a session that spans two Attempts on one path
   * counts for both. A size measure, never dollars.
   */
  notionalCostUSD: number;
  routeDrift: RouteDrift[];
}

export interface TokenBucket {
  /** The start of the hour, as `YYYY-MM-DDTHH:00:00Z`. */
  hour: string;
  model: string;
  inputMiss: number;
  inputHit: number;
  cacheWrite: number;
  output: number;
}

export interface RouteDrift {
  at: string;
  field: 'model' | 'effort';
  from: string;
  to: string;
}

export interface ActivityWindow {
  configDir: string;
  worktree: string;
  /** Records at or after this instant count. */
  from: Date;
  /** Records before this instant count; null means no later Attempt used the path. */
  until: Date | null;
  /** The pinned Route the Attempt was logged with; drift is measured from it. */
  route: Pick<Route, 'model' | 'effort'>;
}

/** `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export function claudeConfigDir(env: NodeJS.ProcessEnv): string {
  const explicit = env['CLAUDE_CONFIG_DIR'];
  return explicit !== undefined && explicit.trim() !== '' ? explicit : join(homeDirectory(env), '.claude');
}

/** Claude Code names a project folder after the cwd with every non-alphanumeric character as `-`. */
export function projectFolder(configDir: string, worktree: string): string {
  return join(configDir, 'projects', worktree.replace(/[^a-zA-Z0-9]/g, '-'));
}

type TranscriptRecord = Record<string, unknown>;

export function readClaudeActivity(window: ActivityWindow): ClaudeActivity {
  const activity: ClaudeActivity = {
    files: [],
    startedAt: null,
    lastActivityAt: null,
    humanTurns: 0,
    commandTurns: 0,
    followUpTurns: 0,
    tokens: [],
    notionalCostUSD: 0,
    routeDrift: [],
  };
  const buckets = new Map<string, TokenBucket>();
  const seenMessages = new Set<string>();
  const assistantRecords: TranscriptRecord[] = [];

  const countTokens = (record: TranscriptRecord): void => {
    const message = assistantMessage(record);
    if (message === null || seenMessages.has(message.id)) return;
    seenMessages.add(message.id);
    const hour = `${(record['timestamp'] as string).slice(0, 13)}:00:00Z`;
    const key = `${hour} ${message.model}`;
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = { hour, model: message.model, inputMiss: 0, inputHit: 0, cacheWrite: 0, output: 0 };
      buckets.set(key, bucket);
    }
    bucket.inputMiss += message.usage.input_tokens;
    bucket.inputHit += message.usage.cache_read_input_tokens;
    bucket.cacheWrite += message.usage.cache_creation_input_tokens;
    bucket.output += message.usage.output_tokens;
  };

  const inWindow = (record: TranscriptRecord): boolean => {
    const at = typeof record['timestamp'] === 'string' ? Date.parse(record['timestamp']) : Number.NaN;
    if (Number.isNaN(at)) {
      return false;
    }
    return at >= window.from.getTime() && (window.until === null || at < window.until.getTime());
  };

  const touch = (record: TranscriptRecord): void => {
    const at = record['timestamp'] as string;
    if (activity.startedAt === null || at < activity.startedAt) activity.startedAt = at;
    if (activity.lastActivityAt === null || at > activity.lastActivityAt) activity.lastActivityAt = at;
  };

  const folder = projectFolder(window.configDir, window.worktree);
  for (const session of sessionFiles(folder)) {
    const content = readFileSync(session, 'utf8');
    const records = parse(content).filter(inWindow);
    const subagents = subagentFiles(session)
      .map((path) => ({ path, content: readFileSync(path, 'utf8') }))
      .map((file) => ({ ...file, records: parse(file.content).filter(inWindow) }))
      .filter((file) => file.records.length > 0);
    if (records.length === 0 && subagents.length === 0) {
      continue;
    }

    activity.files.push({ path: session, content, subagent: false });
    activity.notionalCostUSD += lastCostState(content);
    for (const record of records) {
      touch(record);
      countTokens(record);
      if (assistantMessage(record) !== null) assistantRecords.push(record);
      if (isHumanTurn(record)) {
        activity.humanTurns += 1;
        if (isCommand(record)) activity.commandTurns += 1;
      }
    }
    for (const file of subagents) {
      activity.files.push({ path: file.path, content: file.content, subagent: true });
      for (const record of file.records) {
        touch(record);
        countTokens(record);
      }
    }
  }

  activity.tokens = [...buckets.values()].sort(
    (a, b) => a.hour.localeCompare(b.hour) || a.model.localeCompare(b.model),
  );
  activity.notionalCostUSD = Math.round(activity.notionalCostUSD * 1e6) / 1e6;
  activity.routeDrift = routeDrift(assistantRecords, window.route);

  activity.followUpTurns = Math.max(0, activity.humanTurns - activity.commandTurns - 1);
  return activity;
}

/**
 * Changes in `(model, effort)` across the top-level sessions' responses, starting from the
 * pinned Route. Subagents run on their own models by design, so they never count.
 */
function routeDrift(records: TranscriptRecord[], route: Pick<Route, 'model' | 'effort'>): RouteDrift[] {
  const drift: RouteDrift[] = [];
  let current: { model: string; effort: string } = { model: route.model, effort: route.effort };
  const ordered = [...records].sort((a, b) => String(a['timestamp']).localeCompare(String(b['timestamp'])));
  for (const record of ordered) {
    const at = record['timestamp'] as string;
    const model = assistantMessage(record)?.model;
    const effort = typeof record['effort'] === 'string' ? record['effort'] : undefined;
    if (model !== undefined && model !== current.model) {
      drift.push({ at, field: 'model', from: current.model, to: model });
      current = { ...current, model };
    }
    if (effort !== undefined && effort !== current.effort) {
      drift.push({ at, field: 'effort', from: current.effort, to: effort });
      current = { ...current, effort };
    }
  }
  return drift;
}

interface Usage {
  input_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  output_tokens: number;
}

/** A real API response; Claude Code's `<synthetic>` error records carry no usage. */
function assistantMessage(record: TranscriptRecord): { id: string; model: string; usage: Usage } | null {
  if (record['type'] !== 'assistant') return null;
  const message = record['message'];
  if (typeof message !== 'object' || message === null) return null;
  const { id, model, usage } = message as { id?: unknown; model?: unknown; usage?: unknown };
  if (typeof id !== 'string' || typeof model !== 'string' || model === '<synthetic>') return null;
  if (typeof usage !== 'object' || usage === null) return null;
  const field = (name: keyof Usage): number => {
    const value = (usage as Record<string, unknown>)[name];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };
  return {
    id,
    model,
    usage: {
      input_tokens: field('input_tokens'),
      cache_read_input_tokens: field('cache_read_input_tokens'),
      cache_creation_input_tokens: field('cache_creation_input_tokens'),
      output_tokens: field('output_tokens'),
    },
  };
}

/** `cost-state` records hold the session's running total, so the last one is the session's cost. */
function lastCostState(content: string): number {
  let total = 0;
  for (const record of parse(content)) {
    if (record['type'] === 'cost-state' && typeof record['totalCostUSD'] === 'number') {
      total = record['totalCostUSD'];
    }
  }
  return total;
}

function sessionFiles(folder: string): string[] {
  if (!existsSync(folder)) {
    return [];
  }
  return readdirSync(folder)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()
    .map((name) => join(folder, name))
    .filter((path) => statSync(path).isFile());
}

function subagentFiles(session: string): string[] {
  const directory = join(session.slice(0, -'.jsonl'.length), 'subagents');
  if (!existsSync(directory)) {
    return [];
  }
  return readdirSync(directory)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()
    .map((name) => join(directory, name));
}

/** Lines Claude Code was still writing, or that are otherwise unreadable, are skipped. */
function parse(content: string): TranscriptRecord[] {
  const records: TranscriptRecord[] = [];
  for (const line of content.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null) records.push(parsed as TranscriptRecord);
    } catch {
      // A partial last line from a live session.
    }
  }
  return records;
}

function isHumanTurn(record: TranscriptRecord): boolean {
  const origin = record['origin'];
  return (
    record['type'] === 'user' &&
    typeof origin === 'object' &&
    origin !== null &&
    (origin as { kind?: unknown }).kind === 'human'
  );
}

/** A slash command (skill invocation or local command) or a `!` shell command, not a request for work. */
function isCommand(record: TranscriptRecord): boolean {
  const text = messageText(record).trimStart();
  return /^<(command-message|command-name|local-command-[a-z]+|bash-input)>/.test(text);
}

function messageText(record: TranscriptRecord): string {
  const message = record['message'];
  if (typeof message !== 'object' || message === null) return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block: unknown) =>
        typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text'
          ? String((block as { text?: unknown }).text ?? '')
          : '',
      )
      .join('');
  }
  return '';
}
