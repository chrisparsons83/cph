import type { Config, RuleKey, Tier } from './config.js';

export type Size = 'S' | 'M' | 'L';
export type ScoreSource = 'label' | 'flag' | 'default';

export interface TicketScore {
  size: Size | null;
  verifiable: boolean | null;
  source: ScoreSource;
}

/**
 * Reads `size:s|m|l` and `verifiable:yes|no` labels. With either input missing the
 * Ticket is unscored, though a value that is present is kept for the scoring prompt.
 */
export function scoreFromLabels(labels: readonly string[]): TicketScore {
  let size: Size | null = null;
  let verifiable: boolean | null = null;

  for (const label of labels) {
    const name = label.toLowerCase();
    if (name === 'size:s' || name === 'size:m' || name === 'size:l') {
      size = name.slice('size:'.length).toUpperCase() as Size;
    } else if (name === 'verifiable:yes' || name === 'verifiable:no') {
      verifiable = name.endsWith(':yes');
    }
  }

  return {
    size,
    verifiable,
    source: size !== null && verifiable !== null ? 'label' : 'default',
  };
}

/** Unscored: missing Size or Verifiable, so the rule table's default Tier is used. */
export function isUnscored(score: TicketScore): boolean {
  return score.size === null || score.verifiable === null;
}

export function ruleKeyFor(score: TicketScore): RuleKey {
  if (isUnscored(score)) {
    return 'unscored';
  }
  return `${score.size}:${score.verifiable ? 'yes' : 'no'}` as RuleKey;
}

/** Picks the starting Tier. Opus-high is never reachable here: the config forbids it. */
export function pickTier(config: Config, score: TicketScore): Tier {
  const key = ruleKeyFor(score);
  const name = config.rules[key];
  const tier = config.ladder.find((candidate) => candidate.name === name);
  if (!tier) {
    throw new Error(`config rule ${key} names unknown Tier "${name}"`);
  }
  return tier;
}
