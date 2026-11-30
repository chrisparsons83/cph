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

export function isSize(value: unknown): value is Size {
  return value === 'S' || value === 'M' || value === 'L';
}

/** The label that writes a Size onto an issue. */
export function sizeLabel(size: Size): string {
  return `size:${size.toLowerCase()}`;
}

/** The label that writes a Verifiable value onto an issue. */
export function verifiableLabel(verifiable: boolean): string {
  return `verifiable:${verifiable ? 'yes' : 'no'}`;
}

/** A score with both of the Router's inputs present: what the page's Score form writes. */
export interface CompleteScore {
  size: Size;
  verifiable: boolean;
}

/**
 * The score labels to add to an issue carrying `labels` so it says `score`, and those to take off
 * because they say otherwise.
 */
export function scoreLabelDiff(labels: readonly string[], score: CompleteScore): { add: string[]; remove: string[] } {
  const wanted = [sizeLabel(score.size), verifiableLabel(score.verifiable)];
  const has = labels.map((label) => label.toLowerCase());
  return {
    add: wanted.filter((label) => !has.includes(label)),
    remove: labels.filter((label) => isScoreLabel(label) && !wanted.includes(label.toLowerCase())),
  };
}

function isScoreLabel(label: string): boolean {
  const { size, verifiable } = scoreFromLabels([label]);
  return size !== null || verifiable !== null;
}

/** Unscored: missing Size or Verifiable, so the rule table's default Tier is used. */
export function isUnscored(score: Pick<TicketScore, 'size' | 'verifiable'>): boolean {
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
  return lookUp(config, config.rules, score);
}

/** Picks the Tier a Review runs on, from the Review rule table. */
export function pickReviewTier(config: Config, score: TicketScore): Tier {
  return lookUp(config, config.reviewRules, score);
}

function lookUp(config: Config, table: Config['rules'], score: TicketScore): Tier {
  const key = ruleKeyFor(score);
  const name = table[key];
  const tier = config.ladder.find((candidate) => candidate.name === name);
  if (!tier) {
    throw new Error(`config rule ${key} names unknown Tier "${name}"`);
  }
  return tier;
}
