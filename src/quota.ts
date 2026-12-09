import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { Harness, HeadroomConfig } from './config.js';
import { roundDecimal } from './pricing.js';
import type { EventStore } from './store.js';
import type { RateLimitHit } from './transcripts.js';

/**
 * Claude subscription quota, as Claude Code's status line reports it. `cph statusline` appends
 * one sample per change to `quota.jsonl`; everything else here reads those samples. A window is
 * the 5-hour or the 7-day quota, and `usedPct` is how much of it is used (Headroom is what's left).
 */

/** A quota window: the 5-hour or the 7-day. */
export type QuotaWindow = 'fiveHour' | 'sevenDay';

const QUOTA_WINDOWS: readonly QuotaWindow[] = ['fiveHour', 'sevenDay'];

/** How long each window lasts, from one reset to the next. */
const WINDOW_MS: Record<QuotaWindow, number> = {
  fiveHour: 5 * 60 * 60 * 1000,
  sevenDay: 7 * 24 * 60 * 60 * 1000,
};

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
  /**
   * What the session had cost so far as notional USD, Claude Code's running total. Absent from
   * samples written before it was recorded, and when the input gave none.
   */
  sessionCostUSD?: number;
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

/** A quota window is fully used at 100%; an estimate never runs past it. */
const MAX_QUOTA_PCT = 100;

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
  const cost = input['cost'];
  return {
    timestamp: now.toISOString(),
    sessionId: typeof sessionId === 'string' ? sessionId : '',
    fiveHour,
    sevenDay,
    ...sessionCost(isRecord(cost) ? cost['total_cost_usd'] : undefined),
  };
}

/** The sample's cost field, left out when there is no usable cost. */
function sessionCost(value: unknown): Pick<QuotaSample, 'sessionCostUSD'> {
  return typeof value === 'number' && Number.isFinite(value) ? { sessionCostUSD: value } : {};
}

/** `resets_at` is in epoch seconds. */
function readingFrom(value: unknown): WindowReading | null {
  if (!isRecord(value)) return null;
  const used = value['used_percentage'];
  const resets = value['resets_at'];
  if (typeof used !== 'number' || !Number.isFinite(used) || typeof resets !== 'number' || !Number.isFinite(resets)) {
    return null;
  }
  const resetsAt = new Date(resets * 1000);
  return Number.isNaN(resetsAt.getTime()) ? null : { usedPct: used, resetsAt: resetsAt.toISOString() };
}

/** How long each window runs, ending at its reset. */
const WINDOW_LENGTH_MS: Record<QuotaWindow, number> = {
  fiveHour: 5 * 60 * 60 * 1000,
  sevenDay: 7 * 24 * 60 * 60 * 1000,
};
/** A window instance needs this many ticks before a rate is fitted over it. */
const MIN_TICKS = 3;

/** The reading a window had reached, and what every session together had spent by then. */
interface Mark {
  usedPct: number;
  spentUSD: number;
}

/** One reset of a window, as the samples that carry a cost saw it. */
interface WindowInstance {
  resetsAt: number;
  /** The highest reading so far, as it was when first seen. */
  reached: Mark;
  /** Each rise of the reading, oldest first. */
  ticks: Mark[];
}

/** The rates the samples give, fitted once for any number of questions. */
export interface QuotaRates {
  /**
   * Quota points per notional dollar around `at`: fitted over the ticks of the window instance
   * `at` falls in, else of the one before it. Null when neither has enough of them.
   */
  rate(window: QuotaWindow, at: Date): number | null;
  /**
   * The Quota estimate of work around `at` that cost this much: the 7d Quota points its notional
   * dollars come to. Null with no cost, with no rate, or for work from before any session cost
   * was sampled, which is never backfilled.
   */
  estimate(notionalCostUSD: number, at: Date): number | null;
  /**
   * How much of a window is used at `at`, given `reading`: the highest reading of that reset,
   * plus what every session has spent since it was first seen, never reaching the next whole
   * point (or past 100%) before Anthropic reports it. Null with no rate, or once the window has
   * reset.
   */
  usedNow(window: QuotaWindow, reading: WindowReading, at: Date): number | null;
}

export function fitQuota(samples: readonly QuotaSample[]): QuotaRates {
  const { instances, spentUSD } = windowInstances(samples);
  const costedSince = samples.reduce(
    (first, sample) => (sample.sessionCostUSD === undefined ? first : Math.min(first, Date.parse(sample.timestamp))),
    Infinity,
  );
  const rate = (window: QuotaWindow, at: Date): number | null => {
    const time = at.getTime();
    const list = instances[window];
    const next = list.findIndex((instance) => instance.resetsAt > time);
    const index = next === -1 ? list.length : next;
    const current = list[index];
    // The next instance to reset holds `at` only if it had begun by then.
    const holding = current !== undefined && current.resetsAt - WINDOW_LENGTH_MS[window] <= time ? current : undefined;
    return rateOver(holding) ?? rateOver(list[index - 1]);
  };
  return {
    rate,
    estimate(notionalCostUSD, at) {
      if (!(notionalCostUSD > 0) || !(at.getTime() >= costedSince)) return null;
      const perDollar = rate('sevenDay', at);
      return perDollar === null ? null : roundDecimal(notionalCostUSD * perDollar);
    },
    usedNow(window, reading, at) {
      const resetsAt = Date.parse(reading.resetsAt);
      const perDollar = rate(window, at);
      if (perDollar === null || !(resetsAt > at.getTime())) return null;
      const reached = instances[window].find((instance) => sameReset(instance.resetsAt, resetsAt))?.reached;
      // A higher reading than any sampled with a cost has had nothing spent since.
      const latest = reached !== undefined && reached.usedPct >= reading.usedPct ? reached : { usedPct: reading.usedPct, spentUSD };
      return Math.min(latest.usedPct + (spentUSD - latest.spentUSD) * perDollar, latest.usedPct + 0.9, MAX_QUOTA_PCT);
    },
  };
}

/** Whether two reset times name the same window instance. */
function sameReset(a: number, b: number): boolean {
  return Math.abs(a - b) <= RESET_TOLERANCE_MS;
}

/**
 * Each window's instances with their ticks, and what every session spent in all. Only samples
 * that carry a cost count, since a tick with no known spend behind it fits nothing.
 */
function windowInstances(samples: readonly QuotaSample[]): {
  instances: Record<QuotaWindow, WindowInstance[]>;
  spentUSD: number;
} {
  const instances: Record<QuotaWindow, WindowInstance[]> = { fiveHour: [], sevenDay: [] };
  const costs = new Map<string, number>();
  let spentUSD = 0;
  const inOrder = [...samples].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  for (const sample of inOrder) {
    const cost = sample.sessionCostUSD;
    if (cost === undefined) continue;
    const before = costs.get(sample.sessionId);
    // A cost that went down (a resume or restart) is a new baseline, never negative spend.
    if (before !== undefined) spentUSD += Math.max(0, cost - before);
    costs.set(sample.sessionId, cost);
    for (const window of QUOTA_WINDOWS) {
      const reading = sample[window];
      if (reading === null) continue;
      const resetsAt = Date.parse(reading.resetsAt);
      const mark = { usedPct: reading.usedPct, spentUSD };
      const instance = instances[window].find((known) => sameReset(known.resetsAt, resetsAt));
      if (instance === undefined) {
        instances[window].push({ resetsAt, reached: mark, ticks: [] });
      } else if (mark.usedPct > instance.reached.usedPct) {
        instance.reached = mark;
        instance.ticks.push(mark);
      }
    }
  }
  for (const list of Object.values(instances)) list.sort((a, b) => a.resetsAt - b.resetsAt);
  return { instances, spentUSD };
}

/** Points per dollar from the first tick to the last: what came before the first has an unknown share of a point. */
function rateOver(instance: WindowInstance | undefined): number | null {
  if (instance === undefined || instance.ticks.length < MIN_TICKS) return null;
  const first = instance.ticks[0]!;
  const last = instance.ticks.at(-1)!;
  const dollars = last.spentUSD - first.spentUSD;
  return dollars > 0 ? (last.usedPct - first.usedPct) / dollars : null;
}

/**
 * The short line the status bar shows, such as `5h ~67.4% · 7d ~31.8%`: each window's live
 * estimate, fitted from `history` (the samples recorded before this one). The `~` marks an
 * estimate; a window with no rate shows the sample's own reading as a whole number, unmarked.
 */
export function statusLine(sample: QuotaSample, history: readonly QuotaSample[] = []): string {
  const rates = fitQuota([...history, sample]);
  const now = new Date(sample.timestamp);
  const part = (label: string, window: QuotaWindow): string[] => {
    const reading = sample[window];
    if (reading === null) return [];
    const used = shownUsed(rates, window, reading, now);
    return [`${label} ${used.estimate ? `~${used.pct.toFixed(1)}` : String(used.pct)}%`];
  };
  return [...part('5h', 'fiveHour'), ...part('7d', 'sevenDay')].join(' · ');
}

/**
 * A window's used share as the status bar shows it: to one decimal when a rate fits an estimate,
 * else the sample's whole-point reading. The page's Headroom is `100 -` this, so the two agree.
 */
function shownUsed(rates: QuotaRates, window: QuotaWindow, reading: WindowReading, at: Date): { pct: number; estimate: boolean } {
  const used = rates.usedNow(window, reading, at);
  return used === null ? { pct: Math.round(reading.usedPct), estimate: false } : { pct: Number(used.toFixed(1)), estimate: true };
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

/**
 * Appends the sample unless the newest one (`last`) already says the same thing: the same
 * session, quota readings and session cost. Returns whether it wrote.
 */
export function recordSample(store: EventStore, sample: QuotaSample, last = readSamples(store).at(-1)): boolean {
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
  const hint = goesToWaste(headroomPct, hoursToReset, config);
  const left = `7d Headroom ${Math.round(headroomPct)}% left, resets in ${formatHours(hoursToReset)}`;
  return {
    sevenDay: { usedPct: reading.usedPct, headroomPct, resetsAt: reading.resetsAt, hoursToReset },
    hint,
    summary: hint ? `${left} - consider a Claude Tier` : left,
  };
}

/**
 * How a window's Headroom reads on the page, checked in this order: `stale` once its reset has
 * passed since the last sample, then `critical` by Headroom alone, then `behind` or `ahead` when
 * Headroom is well under or over Pace, else `onPace`.
 */
export type QuotaLevel = 'stale' | 'critical' | 'behind' | 'ahead' | 'onPace';

/** The levels of a window with a Headroom to show: every one but `stale`. */
export type HeadroomLevel = Exclude<QuotaLevel, 'stale'>;

/** Below this much Headroom a window is critical. Display only, so not config. */
const CRITICAL_HEADROOM_PCT = 10;
/** More than this many points from Pace is behind or ahead of it. Display only, so not config. */
const PACE_MARGIN_PCT = 10;
/** The 5h row shows only with this much Headroom or less: until then it needs no attention. */
const FIVE_HOUR_SHOWN_AT_PCT = 10;

/**
 * One window as the page's header shows it. A stale window has no Headroom: spend outside
 * cph-launched sessions isn't sampled, so nothing says how much of the new window is left.
 */
export type WindowReadout =
  | { level: 'stale'; resetsAt: string }
  | {
      level: HeadroomLevel;
      /** `100 -` what the status bar would show: one decimal when an estimate, else a whole point. */
      headroomPct: number;
      /** Fitted from a rate, as the status bar marks with `~`. */
      estimate: boolean;
      /** Pace: the percentage of the window's time still to run. */
      pacePct: number;
      /** The launch view's hint would hold: this quota goes to waste unless a Claude Tier runs. */
      waste: boolean;
      resetsAt: string;
    };

/**
 * The quota readout of the page's header; null with no window to show. A window is null when the
 * newest sample lacks it, and the 5h also until it is nearly spent or once it is stale.
 */
export interface QuotaReadout extends PerWindow<WindowReadout> {
  /** When the newest sample was taken. */
  sampledAt: string;
  /** The newest sample is old enough for the page to say how old. */
  outdated: boolean;
}

/** A newest sample older than this gets an `as of … ago` on the page. */
const OUTDATED_AFTER_MS = 15 * 60 * 1000;

/** Each shown window's Headroom, Pace, reset and level as of `now`, from the newest sample at or before it. */
export function quotaReadout(samples: readonly QuotaSample[], config: HeadroomConfig, now: Date): QuotaReadout | null {
  const latest = latestAtOrBefore(samples, now.getTime());
  if (latest === undefined) return null;
  const rates = fitQuota(samples);
  const windowReadout = (window: QuotaWindow): WindowReadout | null => {
    const reading = latest[window];
    if (reading === null) return null;
    const msToReset = Date.parse(reading.resetsAt) - now.getTime();
    if (!(msToReset > 0)) return { level: 'stale', resetsAt: reading.resetsAt };
    const used = shownUsed(rates, window, reading, now);
    const headroomPct = used.estimate ? roundDecimal(100 - used.pct) : Math.max(0, 100 - used.pct);
    const pacePct = Math.min(100, (msToReset * 100) / WINDOW_MS[window]);
    // `waste` reads the sample's Headroom, as `headroomNote` does, so the header and the launch
    // view's hint never disagree.
    const waste =
      window === 'sevenDay' && goesToWaste(Math.max(0, 100 - reading.usedPct), msToReset / (60 * 60 * 1000), config);
    return { level: headroomLevel(headroomPct, pacePct), headroomPct, estimate: used.estimate, pacePct, waste, resetsAt: reading.resetsAt };
  };
  const five = windowReadout('fiveHour');
  const fiveHour = five !== null && five.level !== 'stale' && five.headroomPct <= FIVE_HOUR_SHOWN_AT_PCT ? five : null;
  const sevenDay = windowReadout('sevenDay');
  if (fiveHour === null && sevenDay === null) return null;
  return {
    sampledAt: latest.timestamp,
    outdated: now.getTime() - Date.parse(latest.timestamp) > OUTDATED_AFTER_MS,
    fiveHour,
    sevenDay,
  };
}

function headroomLevel(headroomPct: number, pacePct: number): HeadroomLevel {
  if (headroomPct < CRITICAL_HEADROOM_PCT) return 'critical';
  if (headroomPct < pacePct - PACE_MARGIN_PCT) return 'behind';
  if (headroomPct > pacePct + PACE_MARGIN_PCT) return 'ahead';
  return 'onPace';
}

/** 7d Headroom is high and the reset close: unless a Claude Tier runs, the quota goes to waste. */
function goesToWaste(headroomPct: number, hoursToReset: number, config: HeadroomConfig): boolean {
  return headroomPct > config.hintAbovePct && hoursToReset <= config.hintWithinHours;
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
  return (
    a.sessionId === b.sessionId &&
    a.sessionCostUSD === b.sessionCostUSD &&
    same(a.fiveHour, b.fiveHour) &&
    same(a.sevenDay, b.sevenDay)
  );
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
    ...sessionCost(value['sessionCostUSD']),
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
  for (const sample of samples) {
    for (const window of QUOTA_WINDOWS) {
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
