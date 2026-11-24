import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { Harness, HeadroomConfig } from './config.js';
import type { EventStore } from './store.js';
import type { RateLimitHit } from './transcripts.js';

/**
 * Claude subscription quota, as Claude Code's status line reports it. `cph statusline` appends
 * one sample per change to `quota.jsonl`; everything else here reads those samples. A window is
 * the 5-hour or the 7-day quota, and `usedPct` is how much of it is used (Headroom is what's left).
 */

/** A quota window: the 5-hour or the 7-day. */
export type QuotaWindow = 'fiveHour' | 'sevenDay';

/** One value per quota window; a window with nothing to say is null. */
export type PerWindow<T> = { [W in QuotaWindow]: T | null };

/** Only Claude Code runs on the subscription, so only its Attempts spend (and record) this quota. */
export function spendsClaudeQuota(harness: Harness): boolean {
  return harness === 'claude-code';
}

export interface WindowReading {
  usedPct: number;
  /** When the window resets, as an ISO instant. */
  resetsAt: string;
}

/** One line of `quota.jsonl`. A window the status line didn't report is null. */
export interface QuotaSample extends PerWindow<WindowReading> {
  timestamp: string;
  sessionId: string;
}

/**
 * The quota used as an Attempt started, from the newest sample: it is account-wide, so any
 * session's sample counts. Headroom is `100 - usedPct`; the event field keeps the spec's name,
 * `headroomAtStart`, and holds this.
 */
export interface QuotaAtStart extends PerWindow<WindowReading> {
  sampledAt: string;
}

/** A sample at or above this is taken as a rate limit hit when the transcript names none. */
const NEAR_LIMIT_PCT = 99;

/**
 * Turns the JSON Claude Code pipes to a status-line command into a sample, or null when it
 * carries no subscription quota (an API-key session, or before the first response).
 */
export function sampleFromStatusInput(input: unknown, now: Date): QuotaSample | null {
  if (!isRecord(input)) return null;
  const limits = input['rate_limits'];
  if (!isRecord(limits)) return null;
  const fiveHour = readingFrom(limits['five_hour']);
  const sevenDay = readingFrom(limits['seven_day']);
  if (fiveHour === null && sevenDay === null) return null;
  const sessionId = input['session_id'];
  return {
    timestamp: now.toISOString(),
    sessionId: typeof sessionId === 'string' ? sessionId : '',
    fiveHour,
    sevenDay,
  };
}

/** `resets_at` is in epoch seconds. */
function readingFrom(value: unknown): WindowReading | null {
  if (!isRecord(value)) return null;
  const used = value['used_percentage'];
  const resets = value['resets_at'];
  if (typeof used !== 'number' || !Number.isFinite(used) || typeof resets !== 'number' || !Number.isFinite(resets)) {
    return null;
  }
  return { usedPct: used, resetsAt: new Date(resets * 1000).toISOString() };
}

/** The short line the status bar shows, such as `5h 24% · 7d 41%`. */
export function statusLine(sample: QuotaSample): string {
  const parts: string[] = [];
  if (sample.fiveHour !== null) parts.push(`5h ${Math.round(sample.fiveHour.usedPct)}%`);
  if (sample.sevenDay !== null) parts.push(`7d ${Math.round(sample.sevenDay.usedPct)}%`);
  return parts.join(' · ');
}

export function readSamples(store: EventStore): QuotaSample[] {
  if (!existsSync(store.paths.quota)) return [];
  const samples: QuotaSample[] = [];
  for (const line of readFileSync(store.paths.quota, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed: unknown = JSON.parse(line);
      const sample = asSample(parsed);
      if (sample !== null) samples.push(sample);
    } catch {
      // A line cut short by a crash costs one sample, not the rest.
    }
  }
  return samples;
}

/** Appends the sample unless the newest one already says the same thing. Returns whether it wrote. */
export function recordSample(store: EventStore, sample: QuotaSample): boolean {
  const last = readSamples(store).at(-1);
  if (last !== undefined && sameReading(last, sample)) return false;
  mkdirSync(dirname(store.paths.quota), { recursive: true, mode: 0o700 });
  appendFileSync(store.paths.quota, `${JSON.stringify(sample)}\n`, { mode: 0o600 });
  return true;
}

/**
 * The quota used as an Attempt starts, from the newest sample at or before `now`. A window whose
 * reset has already passed is left out: its percentage describes a window that no longer exists.
 */
export function quotaAtStart(samples: readonly QuotaSample[], now: Date): QuotaAtStart | null {
  const latest = latestAtOrBefore(samples, now.getTime());
  if (latest === undefined) return null;
  const live = (reading: WindowReading | null): WindowReading | null =>
    reading !== null && Date.parse(reading.resetsAt) > now.getTime() ? reading : null;
  const fiveHour = live(latest.fiveHour);
  const sevenDay = live(latest.sevenDay);
  return fiveHour === null && sevenDay === null ? null : { sampledAt: latest.timestamp, fiveHour, sevenDay };
}

/** What the launch view shows beside a non-Claude pick: 7d Headroom, the reset, and whether to hint. */
export interface HeadroomNote {
  sevenDay: { usedPct: number; headroomPct: number; resetsAt: string; hoursToReset: number };
  /** Headroom is high and the reset is close, so quota will go to waste unless a Claude Tier runs. */
  hint: boolean;
  /** One line for the page and `cph start`, such as `7d Headroom 72% left, resets in 18h - consider a Claude Tier`. */
  summary: string;
}

export function headroomNote(
  samples: readonly QuotaSample[],
  config: HeadroomConfig,
  now: Date,
): HeadroomNote | null {
  const reading = quotaAtStart(samples, now)?.sevenDay;
  if (reading === undefined || reading === null) return null;
  const headroomPct = Math.max(0, 100 - reading.usedPct);
  const hoursToReset = (Date.parse(reading.resetsAt) - now.getTime()) / (60 * 60 * 1000);
  const hint = headroomPct > config.hintAbovePct && hoursToReset <= config.hintWithinHours;
  const left = `7d Headroom ${Math.round(headroomPct)}% left, resets in ${formatHours(hoursToReset)}`;
  return {
    sevenDay: { usedPct: reading.usedPct, headroomPct, resetsAt: reading.resetsAt, hoursToReset },
    hint,
    summary: hint ? `${left} - consider a Claude Tier` : left,
  };
}

function formatHours(hours: number): string {
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}

function latestAtOrBefore(samples: readonly QuotaSample[], at: number): QuotaSample | undefined {
  let latest: QuotaSample | undefined;
  for (const sample of samples) {
    const time = Date.parse(sample.timestamp);
    if (time <= at && (latest === undefined || time >= Date.parse(latest.timestamp))) latest = sample;
  }
  return latest;
}

function sameReading(a: QuotaSample, b: QuotaSample): boolean {
  const same = (x: WindowReading | null, y: WindowReading | null): boolean =>
    x === null || y === null ? x === y : x.usedPct === y.usedPct && x.resetsAt === y.resetsAt;
  return a.sessionId === b.sessionId && same(a.fiveHour, b.fiveHour) && same(a.sevenDay, b.sevenDay);
}

function asSample(value: unknown): QuotaSample | null {
  if (!isRecord(value) || typeof value['timestamp'] !== 'string' || Number.isNaN(Date.parse(value['timestamp']))) {
    return null;
  }
  const window = (field: unknown): WindowReading | null => {
    if (!isRecord(field)) return null;
    const { usedPct, resetsAt } = field;
    return typeof usedPct === 'number' && typeof resetsAt === 'string' ? { usedPct, resetsAt } : null;
  };
  return {
    timestamp: value['timestamp'],
    sessionId: typeof value['sessionId'] === 'string' ? value['sessionId'] : '',
    fiveHour: window(value['fiveHour']),
    sevenDay: window(value['sevenDay']),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One window's quota across an Attempt. The Attempt's use is `endPct - startPct`, unless the window rolled over. */
export interface WindowObservation {
  startPct: number;
  endPct: number;
  /** When the window resets, as of the last sample. */
  resetsAt: string;
  /** The window reset during the Attempt, so the two percentages belong to different windows. */
  rolledOver: boolean;
}

/** What an Attempt's snapshot holds about the Claude quota. */
export interface ObservedQuota extends PerWindow<WindowObservation> {
  /** Other sessions (by session_id) that reported quota while the Attempt ran: they spent it too. */
  overlappingSessions: string[];
  rateLimitHits: RateLimitHit[];
}

export interface QuotaWindowQuery {
  /** The Attempt's start. */
  from: Date;
  /** Its last activity, or null before any; samples just after it still count, as a status line trails the work. */
  lastActivityAt: Date | null;
  /** The next Attempt or Review in the worktree, which ends the window. */
  until: Date | null;
  /** The session IDs the Attempt's own transcripts belong to. */
  ownSessions: readonly string[];
  /** The hits the transcript gave. */
  transcriptHits: readonly RateLimitHit[];
}

/** A status line trails the response it follows by moments; this is how long after the last activity still counts. */
const SAMPLE_GRACE_MS = 60_000;
/** The same window's reset time can wander by a moment between samples. */
const RESET_TOLERANCE_MS = 60_000;

export function observeQuota(samples: readonly QuotaSample[], query: QuotaWindowQuery): ObservedQuota {
  const from = query.from.getTime();
  let to = (query.lastActivityAt ?? query.from).getTime() + SAMPLE_GRACE_MS;
  if (query.until !== null) to = Math.min(to, query.until.getTime());
  const inside = samples
    .filter((sample) => {
      const at = Date.parse(sample.timestamp);
      return at >= from && at <= to;
    })
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const before = samples
    .filter((sample) => Date.parse(sample.timestamp) < from)
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  const own = new Set(query.ownSessions);
  const overlapping = [...new Set(inside.map((sample) => sample.sessionId))].filter(
    (session) => session !== '' && !own.has(session),
  );

  const observation = (window: QuotaWindow): WindowObservation | null => {
    const readings = (list: readonly QuotaSample[]): Array<{ at: string; reading: WindowReading }> =>
      list.flatMap((sample) => (sample[window] === null ? [] : [{ at: sample.timestamp, reading: sample[window] }]));
    const inWindow = readings(inside);
    // A reading whose window reset before the Attempt began describes a window that no longer exists.
    const lastBefore = readings(before).at(-1);
    const liveBefore = lastBefore !== undefined && Date.parse(lastBefore.reading.resetsAt) > from ? lastBefore : undefined;
    const start = liveBefore ?? inWindow[0];
    const end = inWindow.at(-1) ?? start;
    if (start === undefined || end === undefined) return null;
    const drift = Math.abs(Date.parse(end.reading.resetsAt) - Date.parse(start.reading.resetsAt));
    return {
      startPct: start.reading.usedPct,
      endPct: end.reading.usedPct,
      resetsAt: end.reading.resetsAt,
      rolledOver: drift > RESET_TOLERANCE_MS,
    };
  };

  return {
    fiveHour: observation('fiveHour'),
    sevenDay: observation('sevenDay'),
    overlappingSessions: overlapping,
    rateLimitHits: query.transcriptHits.length > 0 ? [...query.transcriptHits] : hitsFromSamples(inside),
  };
}

/** Without a message to read, a sample at or near 100% means the limit was hit: once per window reset. */
function hitsFromSamples(samples: readonly QuotaSample[]): RateLimitHit[] {
  const hits: RateLimitHit[] = [];
  const seen = new Set<string>();
  const windows: QuotaWindow[] = ['fiveHour', 'sevenDay'];
  for (const sample of samples) {
    for (const window of windows) {
      const reading = sample[window];
      if (reading === null || reading.usedPct < NEAR_LIMIT_PCT) continue;
      const key = `${window} ${new Date(Math.round(Date.parse(reading.resetsAt) / RESET_TOLERANCE_MS) * RESET_TOLERANCE_MS).toISOString()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ at: sample.timestamp, window, source: 'samples' });
    }
  }
  return hits;
}

/**
 * The 7d quota points an Attempt used, from its `attempt.observed` snapshot; null when it holds
 * no 7d observation or the window reset during the Attempt.
 */
export function sevenDayUsedPct(observed: Record<string, unknown> | null): number | null {
  const quota = observed?.['quota'];
  if (!isRecord(quota) || !isRecord(quota['sevenDay'])) return null;
  const { startPct, endPct, rolledOver } = quota['sevenDay'];
  if (rolledOver === true || typeof startPct !== 'number' || typeof endPct !== 'number') return null;
  return Math.max(0, endPct - startPct);
}
