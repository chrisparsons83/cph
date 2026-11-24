import { priceBuckets } from './pricing.js';
import { sevenDayUsedPct } from './quota.js';
import type { TokenBucket } from './transcripts.js';

/**
 * What an Attempt cost, in three parts that are never blended: Claude quota, DeepSeek dollars and
 * Claude's notional dollars. Notional is a size measure, never added to dollars.
 */
export interface Cost {
  /** 7d quota points used, summed over what was measured; null when none was. */
  sevenDayPct: number | null;
  /** How many Attempts the quota figure covers. */
  sevenDayMeasured: number;
  /** Real money, priced from the token buckets by the price table. */
  deepseekUSD: number;
  /** Claude Code's own running total: what the usage would cost at API prices. */
  notionalUSD: number;
  /** DeepSeek tokens on models the price table doesn't know, so missing from `deepseekUSD`. */
  unpricedTokens: number;
}

export function emptyCost(): Cost {
  return { sevenDayPct: null, sevenDayMeasured: 0, deepseekUSD: 0, notionalUSD: 0, unpricedTokens: 0 };
}

/** A sum with the float noise of adding decimals stripped. */
function sum(a: number, b: number): number {
  return Math.round((a + b) * 1e9) / 1e9;
}

export function addCost(a: Cost, b: Cost): Cost {
  return {
    sevenDayPct: a.sevenDayPct === null && b.sevenDayPct === null ? null : sum(a.sevenDayPct ?? 0, b.sevenDayPct ?? 0),
    sevenDayMeasured: a.sevenDayMeasured + b.sevenDayMeasured,
    deepseekUSD: sum(a.deepseekUSD, b.deepseekUSD),
    notionalUSD: sum(a.notionalUSD, b.notionalUSD),
    unpricedTokens: a.unpricedTokens + b.unpricedTokens,
  };
}

/** The token buckets a snapshot holds, with a missing count read as 0. */
export function bucketsOf(observed: Record<string, unknown> | null): TokenBucket[] {
  const tokens = observed?.['tokens'];
  if (!Array.isArray(tokens)) return [];
  return tokens.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { hour, model, inputMiss, inputHit, cacheWrite, output } = entry as Record<string, unknown>;
    if (typeof hour !== 'string' || typeof model !== 'string') return [];
    const count = (value: unknown): number => (typeof value === 'number' ? value : 0);
    return [{ hour, model, inputMiss: count(inputMiss), inputHit: count(inputHit), cacheWrite: count(cacheWrite), output: count(output) }];
  });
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
    notionalUSD: typeof notional === 'number' ? notional : 0,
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
