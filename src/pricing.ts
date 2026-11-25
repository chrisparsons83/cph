import type { TokenBucket } from './transcripts.js';

/**
 * Prices DeepSeek token buckets into dollars at report time. Dollars are never stored: every
 * figure is worked out from the table below, so bumping the table re-prices old Attempts.
 *
 * Bump `version` whenever a rate, a model or the peak hours change.
 */

export interface Rates {
  /** Dollars per 1M input tokens that missed the cache. */
  inputMiss: number;
  /** Dollars per 1M input tokens served from the cache. */
  inputHit: number;
  /** Dollars per 1M output tokens. */
  output: number;
}

export interface ModelPrice {
  peak: Rates;
  offPeak: Rates;
}

export interface PriceTable {
  version: number;
  checkedOn: string;
  source: string;
  /**
   * Peak is Monday to Friday UTC, from `from` up to but not including `to`. Every other hour is
   * off-peak. Chinese public holidays are off-peak too, but the table does not know them, so
   * those days are priced as peak: an overstatement, never an understatement.
   */
  peakHoursUtc: ReadonlyArray<{ from: number; to: number }>;
  models: Record<string, ModelPrice>;
  /** Retired names that DeepSeek still accepts and bills at another model's price. */
  aliases: Record<string, string>;
}

export const DEEPSEEK_PRICES: PriceTable = {
  version: 1,
  checkedOn: '2026-11-24',
  source: 'https://api-docs.deepseek.com/quick_start/pricing',
  peakHoursUtc: [
    { from: 1, to: 4 },
    { from: 6, to: 10 },
  ],
  models: {
    'deepseek-flash': {
      peak: { inputMiss: 0.3, inputHit: 0.006, output: 1.2 },
      offPeak: { inputMiss: 0.15, inputHit: 0.003, output: 0.6 },
    },
    'deepseek-v4-pro': {
      peak: { inputMiss: 1.32, inputHit: 0.044, output: 3.96 },
      offPeak: { inputMiss: 0.66, inputHit: 0.022, output: 1.98 },
    },
  },
  aliases: {
    'deepseek-v4-flash': 'deepseek-flash',
    'deepseek-v4-flash-vision-exp': 'deepseek-flash',
  },
};

/** Rounds away the float noise from a sum of decimals. */
export function roundDecimal(value: number): number {
  return Math.round(value * 1e9) / 1e9;
}

/** The model a bucket is billed as, or null when the table has no price for it. */
function priceableModel(model: string): string | null {
  const name = DEEPSEEK_PRICES.aliases[model] ?? model;
  return name in DEEPSEEK_PRICES.models ? name : null;
}

/** Whether DeepSeek's API bills the model: any `deepseek-` model, priced or not. */
function isDeepseekModel(model: string): boolean {
  return model.startsWith('deepseek-');
}

function isPeak(hour: string): boolean {
  const at = new Date(hour);
  const day = at.getUTCDay();
  if (day === 0 || day === 6) return false;
  const h = at.getUTCHours();
  return DEEPSEEK_PRICES.peakHoursUtc.some(({ from, to }) => h >= from && h < to);
}

export interface PricedTokens {
  usd: number;
  /** Tokens on DeepSeek models the table has no price for; they add nothing to `usd`. */
  unpricedTokens: number;
}

/**
 * Dollars for the DeepSeek buckets among `buckets`. Models from other providers are ignored:
 * Claude's cost is quota and notional dollars, never priced here. DeepSeek bills no separate
 * cache write, so those tokens are priced as missed input.
 */
export function priceBuckets(buckets: readonly TokenBucket[]): PricedTokens {
  let usd = 0;
  let unpricedTokens = 0;
  for (const bucket of buckets) {
    if (!isDeepseekModel(bucket.model)) continue;
    const name = priceableModel(bucket.model);
    if (name === null) {
      unpricedTokens += bucket.inputMiss + bucket.inputHit + bucket.cacheWrite + bucket.output;
      continue;
    }
    const price = DEEPSEEK_PRICES.models[name]!;
    const rates = isPeak(bucket.hour) ? price.peak : price.offPeak;
    usd +=
      ((bucket.inputMiss + bucket.cacheWrite) * rates.inputMiss + bucket.inputHit * rates.inputHit + bucket.output * rates.output) /
      1_000_000;
  }
  // Rates have at most six decimals per token, so this only strips float noise.
  return { usd: roundDecimal(usd), unpricedTokens };
}
