import { priceBuckets, roundDecimal } from './pricing.js';
import { sevenDayUsedPct, type QuotaRates } from './quota.js';
import { bucketsOf } from './transcripts.js';

/**
 * What an Attempt cost, in three parts that are never blended: Claude quota, DeepSeek dollars and
 * Claude's notional cost. Notional is a size measure, never added to dollars.
 */
export interface Cost {
  /**
   * 7d Quota points used, summed over what has a figure: each one's Quota estimate, else its
   * measured whole points. Null when none has either.
   */
  sevenDayPct: number | null;
  /** How many Attempts the quota figure covers. */
  sevenDayMeasured: number;
  /** Real money, priced from the token buckets by the price table. */
  deepseekUSD: number;
  /** Claude Code's own running total: what the usage would cost at API prices. */
  notionalCostUSD: number;
  /** DeepSeek tokens on models the price table doesn't know, so missing from `deepseekUSD`. */
  unpricedTokens: number;
}

export function emptyCost(): Cost {
  return { sevenDayPct: null, sevenDayMeasured: 0, deepseekUSD: 0, notionalCostUSD: 0, unpricedTokens: 0 };
}

/** Adds two decimals with the float noise of the addition stripped. */
function addDecimals(a: number, b: number): number {
  return roundDecimal(a + b);
}

export function addCost(a: Cost, b: Cost): Cost {
  return {
    sevenDayPct: a.sevenDayPct === null && b.sevenDayPct === null ? null : addDecimals(a.sevenDayPct ?? 0, b.sevenDayPct ?? 0),
    sevenDayMeasured: a.sevenDayMeasured + b.sevenDayMeasured,
    deepseekUSD: addDecimals(a.deepseekUSD, b.deepseekUSD),
    notionalCostUSD: addDecimals(a.notionalCostUSD, b.notionalCostUSD),
    unpricedTokens: a.unpricedTokens + b.unpricedTokens,
  };
}

/**
 * Adds `other` into `target` in place, so a report row that holds the cost fields flat can still
 * be a Cost.
 */
export function addCostInto(target: Cost, other: Cost): void {
  const total = addCost(target, other);
  target.sevenDayPct = total.sevenDayPct;
  target.sevenDayMeasured = total.sevenDayMeasured;
  target.deepseekUSD = total.deepseekUSD;
  target.notionalCostUSD = total.notionalCostUSD;
  target.unpricedTokens = total.unpricedTokens;
}

/**
 * The cost of the work one recorded figure counted: an observed snapshot, or a stored event such
 * as a `grader.run`. All zero when there is neither. Without `rates` the quota figure is the
 * measured one.
 */
export function costOf(source: Record<string, unknown> | null, rates: QuotaRates | null = null): Cost {
  const { usd, unpricedTokens } = priceBuckets(bucketsOf(source));
  const recorded = source?.['notionalCostUSD'];
  const notionalCostUSD = typeof recorded === 'number' ? recorded : 0;
  const quota = rates?.estimate(notionalCostUSD, workedAt(source)) ?? sevenDayUsedPct(source);
  return {
    sevenDayPct: quota,
    sevenDayMeasured: quota === null ? 0 : 1,
    deepseekUSD: usd,
    notionalCostUSD,
    unpricedTokens,
  };
}

/** When a recorded figure's work was done: its last activity, else when its event was written. */
function workedAt(source: Record<string, unknown> | null): Date {
  const at = source?.['lastActivityAt'] ?? source?.['ts'];
  return new Date(typeof at === 'string' ? at : Number.NaN);
}

/**
 * The model that did most of the work, by tokens: the resolved model ID a transcript recorded,
 * as against the alias the Route pinned. Null when the snapshot counted no tokens.
 */
export function resolvedModelOf(observed: Record<string, unknown> | null): string | null {
  const totals = new Map<string, number>();
  for (const bucket of bucketsOf(observed)) {
    totals.set(bucket.model, (totals.get(bucket.model) ?? 0) + bucket.inputMiss + bucket.inputHit + bucket.cacheWrite + bucket.output);
  }
  const ranked = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return ranked[0]?.[0] ?? null;
}
