import { priceBuckets, roundDecimal } from './pricing.js';
import { sevenDayUsedPct } from './quota.js';
import { bucketsOf } from './transcripts.js';

/**
 * What an Attempt cost, in three parts that are never blended: Claude quota, DeepSeek dollars and
 * Claude's notional cost. Notional is a size measure, never added to dollars.
 */
export interface Cost {
  /** 7d quota points used, summed over what was measured; null when none was. */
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

/** The cost of the work one snapshot counted; all zero for no snapshot. */
export function costOf(observed: Record<string, unknown> | null): Cost {
  const { usd, unpricedTokens } = priceBuckets(bucketsOf(observed));
  const quota = sevenDayUsedPct(observed);
  const notional = observed?.['notionalCostUSD'];
  return {
    sevenDayPct: quota,
    sevenDayMeasured: quota === null ? 0 : 1,
    deepseekUSD: usd,
    notionalCostUSD: typeof notional === 'number' ? notional : 0,
    unpricedTokens,
  };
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
