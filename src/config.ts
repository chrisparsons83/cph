import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { CphError, messageOf } from './errors.js';

export const HARNESSES = ['claude-code', 'dsh-tui'] as const;
export type Harness = (typeof HARNESSES)[number];

export type Effort = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

const HARNESS_RULES: Record<
  Harness,
  { modelPrefix: string; efforts: readonly Effort[] }
> = {
  'claude-code': {
    modelPrefix: 'claude-',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  'dsh-tui': {
    modelPrefix: 'deepseek-',
    efforts: ['off', 'low', 'high', 'max'],
  },
};

/** The effort levels each Harness accepts, for choosing an Off-Ladder Route. */
export const HARNESS_EFFORTS: Record<Harness, readonly Effort[]> = {
  'claude-code': HARNESS_RULES['claude-code'].efforts,
  'dsh-tui': HARNESS_RULES['dsh-tui'].efforts,
};

const MODEL_ALIASES = new Set(['opus', 'sonnet', 'haiku', 'fable', 'best', 'opusplan', 'default']);

/** Short names accepted for `--route`, alongside the Harness IDs the config uses. */
const HARNESS_ALIASES: Record<string, Harness> = { claude: 'claude-code', dsh: 'dsh-tui' };

export const RULE_KEYS = [
  'S:yes',
  'S:no',
  'M:yes',
  'M:no',
  'L:yes',
  'L:no',
  'unscored',
] as const;
export type RuleKey = (typeof RULE_KEYS)[number];

export interface RouteChoice {
  harness: Harness;
  model: string;
  effort: Effort;
}

export interface Tier extends RouteChoice {
  name: string;
}

/** A Route as logged on an Attempt: a RouteChoice plus the observed Harness version. */
export interface Route extends RouteChoice {
  harnessVersion: string | null;
}

export interface HeadroomConfig {
  hintAbovePct: number;
  hintWithinHours: number;
}

export interface Config {
  /** One version number covers the Ladder, the rule table, the grader and the thresholds. */
  version: number;
  /** Lowest rung first. */
  ladder: Tier[];
  rules: Record<RuleKey, string>;
  /** The Tier a Review runs on, by the same keys as `rules`. Any Ladder Tier may review. */
  reviewRules: Record<RuleKey, string>;
  /** The fixed Route for Planning sessions; it is not on the Ladder. */
  planning: RouteChoice;
  /** The Off-Ladder Route `cph grade` runs on, through `claude -p`. */
  grader: RouteChoice;
  headroom: HeadroomConfig;
}

export const DEFAULT_CONFIG_PATH = fileURLToPath(new URL('../config/cph.json', import.meta.url));

/** The config at `$CPH_CONFIG`, or the one shipped with cph. */
export function configFromEnv(env: NodeJS.ProcessEnv): Config {
  return loadConfig(env['CPH_CONFIG'] || DEFAULT_CONFIG_PATH);
}

/** Just the Route a Tier or logged Route names, without its name or Harness version. */
export function routeChoice(route: RouteChoice): RouteChoice {
  return { harness: route.harness, model: route.model, effort: route.effort };
}

export function loadConfig(path = process.env.CPH_CONFIG || DEFAULT_CONFIG_PATH): Config {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new CphError(`cannot read config at ${path}: ${messageOf(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CphError(`config at ${path} is not valid JSON: ${messageOf(error)}`);
  }

  return validateConfig(parsed, path);
}

export function validateConfig(value: unknown, source = 'config'): Config {
  const root = asObject(value, source);
  const version = root['version'];
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new CphError(`${source}: version must be a positive integer`);
  }

  const ladder = validateLadder(root['ladder'], `${source}: ladder`);
  const rules = validateRules(root['rules'], ladder, `${source}: rules`);
  const reviewRules = validateRuleTable(root['reviewRules'], ladder, `${source}: reviewRules`);
  const planning = validateRouteChoice(root['planning'], `${source}: planning`);
  const grader = validateGrader(root['grader'], ladder, `${source}: grader`);
  const headroom = validateHeadroom(root['headroom'], `${source}: headroom`);

  return { version, ladder, rules, reviewRules, planning, grader, headroom };
}

/** Looks up a Tier by name, as `--tier` and Escalation do. */
export function tierByName(config: Config, name: string): Tier {
  const tier = config.ladder.find((candidate) => candidate.name === name);
  if (tier === undefined) {
    const names = config.ladder.map((candidate) => candidate.name).join(', ');
    throw new CphError(`no Tier "${name}" in the Ladder; one of ${names}`);
  }
  return tier;
}

/** Parses `--route <harness>:<model>:<effort>`, accepting `claude` and `dsh` for the harnesses. */
export function parseRouteSpec(spec: string): RouteChoice {
  const parts = spec.split(':');
  if (parts.length !== 3) {
    throw new CphError(`--route must be <harness>:<model>:<effort>, not "${spec}"`);
  }
  const [harnessName, model, effort] = parts as [string, string, string];
  const harness = HARNESS_ALIASES[harnessName.toLowerCase()] ?? harnessName;
  return validateRouteChoice({ harness, model, effort }, '--route');
}

function validateLadder(value: unknown, where: string): Tier[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new CphError(`${where} must be a non-empty array`);
  }

  const names = new Set<string>();
  return value.map((entry, index) => {
    const at = `${where}[${index}]`;
    const tier = asObject(entry, at);
    const name = tier['name'];
    if (typeof name !== 'string' || name.trim() === '') {
      throw new CphError(`${at}.name must be a non-empty string`);
    }
    if (names.has(name)) {
      throw new CphError(`${at}.name duplicates the Tier "${name}"`);
    }
    names.add(name);
    return { name, ...validateRouteChoice(tier, at) };
  });
}

/** The build rule table: a rule table whose Tiers can't include the top one, which Escalation reaches. */
function validateRules(
  value: unknown,
  ladder: Tier[],
  where: string,
): Record<RuleKey, string> {
  const result = validateRuleTable(value, ladder, where);
  const topTier = ladder.at(-1)?.name;
  if (topTier !== undefined && Object.values(result).includes(topTier)) {
    throw new CphError(`${where}: ${topTier} cannot be a starting Tier; it is reached by Escalation`);
  }
  return result;
}

/** A map from every rule key to a Tier on the Ladder. */
function validateRuleTable(
  value: unknown,
  ladder: Tier[],
  where: string,
): Record<RuleKey, string> {
  const rules = asObject(value, where);
  const tierNames = new Set(ladder.map((tier) => tier.name));
  const result = {} as Record<RuleKey, string>;

  for (const key of RULE_KEYS) {
    const target = rules[key];
    if (typeof target !== 'string') {
      throw new CphError(`${where}.${key} must name a Tier`);
    }
    if (!tierNames.has(target)) {
      throw new CphError(`${where}.${key} names unknown Tier "${target}"`);
    }
    result[key] = target;
  }

  for (const [key, target] of Object.entries(rules)) {
    if (!RULE_KEYS.includes(key as RuleKey) && !tierNames.has(String(target))) {
      throw new CphError(`${where}.${key} names unknown Tier "${String(target)}"`);
    }
  }

  return result;
}

/** Checks a Route given as an object, such as an Off-Ladder Route chosen on the page. */
export function validateRouteChoice(value: unknown, where: string): RouteChoice {
  const route = asObject(value, where);
  const harness = route['harness'];
  if (typeof harness !== 'string' || !HARNESSES.includes(harness as Harness)) {
    throw new CphError(`${where}.harness must be one of ${HARNESSES.join(', ')}`);
  }

  const model = route['model'];
  if (typeof model !== 'string' || model.trim() === '') {
    throw new CphError(`${where}.model must be a non-empty string`);
  }
  if (MODEL_ALIASES.has(model.toLowerCase())) {
    throw new CphError(`${where}.model "${model}" is an alias; use a pinned model ID`);
  }
  const rules = HARNESS_RULES[harness as Harness];
  if (!model.startsWith(rules.modelPrefix)) {
    throw new CphError(
      `${where}.model "${model}" must be a pinned ${harness} ID starting with "${rules.modelPrefix}"`,
    );
  }
  if (harness === 'claude-code' && !/\d/.test(model)) {
    throw new CphError(`${where}.model "${model}" must be a pinned Claude ID, not an alias`);
  }

  const effort = route['effort'];
  const allowed = rules.efforts;
  if (typeof effort !== 'string' || !allowed.includes(effort as Effort)) {
    throw new CphError(`${where}.effort must be one of ${allowed.join(', ')}`);
  }

  return { harness: harness as Harness, model, effort: effort as Effort };
}

/** The grader runs through `claude -p` on a Route no Tier has, so its spend never mixes with a Tier's. */
function validateGrader(value: unknown, ladder: Tier[], where: string): RouteChoice {
  const grader = validateRouteChoice(value, where);
  if (grader.harness !== 'claude-code') {
    throw new CphError(`${where}.harness must be claude-code; the grader runs through \`claude -p\``);
  }
  const tier = ladder.find(
    (candidate) =>
      candidate.harness === grader.harness && candidate.model === grader.model && candidate.effort === grader.effort,
  );
  if (tier !== undefined) {
    throw new CphError(`${where} must be an Off-Ladder Route; it matches the Tier ${tier.name}`);
  }
  return grader;
}

function validateHeadroom(value: unknown, where: string): HeadroomConfig {
  const headroom = asObject(value, where);
  const hintAbovePct = headroom['hintAbovePct'];
  const hintWithinHours = headroom['hintWithinHours'];
  if (typeof hintAbovePct !== 'number' || hintAbovePct < 0 || hintAbovePct > 100) {
    throw new CphError(`${where}.hintAbovePct must be a number from 0 to 100`);
  }
  if (typeof hintWithinHours !== 'number' || hintWithinHours < 0) {
    throw new CphError(`${where}.hintWithinHours must be a non-negative number`);
  }
  return { hintAbovePct, hintWithinHours };
}

function asObject(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CphError(`${where} must be an object`);
  }
  return value as Record<string, unknown>;
}
