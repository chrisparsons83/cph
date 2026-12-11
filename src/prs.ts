import { existsSync } from 'node:fs';

import type { Commit } from './commits.js';
import { tryRunGh } from './gh.js';
import { readRepository } from './issues.js';
import { record, stringOrNull } from './json.js';
import { parseJsonLines, type TranscriptFile } from './transcripts.js';

/**
 * The Attempt's pull request, found through Claude's `pr-link` record first and `gh pr list
 * --head <branch> --state all` otherwise, then refreshed from GitHub on every sweep.
 */

export interface PrSnapshot {
  url: string | null;
  number: number | null;
  /** `open`, `merged` or `closed`, lowercased; null when GitHub could not be asked. */
  state: string | null;
  mergedAt: string | null;
  mergeSha: string | null;
}

/** The PR found for an Attempt, and its commit list when GitHub returned one. */
export interface PrLookup {
  pr: PrSnapshot;
  /** Null when GitHub gave no commit list, so the local branch must be read instead. */
  commits: Commit[] | null;
}

/** The fields every `gh pr` call asks for, in the shape `gh` returns them. */
const PR_FIELDS = 'number,url,state,mergedAt,mergeCommit,commits';

export interface FindPrOptions {
  repo: string | null;
  branch: string | null;
  files: readonly TranscriptFile[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /**
   * `sweep` (the default) looks the PR up by the transcript's link, the snapshot's number or the
   * branch. `watch` is the in-flight watcher's: it never runs the branch lookup, and asks GitHub
   * only about a PR the transcript shows that `known` doesn't carry yet.
   */
  mode?: 'sweep' | 'watch';
  /** The PR the Attempt's newest snapshot carries; null when it has none. */
  known?: PrSnapshot | null;
  /**
   * Watch only: what the Attempt's Review showed of its PR, since the Review is the one that
   * opens it. A null number means only the Review result lines said so (dsh has no `pr-link`).
   */
  hint?: PrHint | null;
  /** PRs already read in one query; a number it lacks is read on its own. */
  batch?: PrBatch;
}

/** The PR a Review's transcript shows. */
export interface PrHint {
  number: number | null;
  repository: string | null;
}

/** The PR's number, URL and repository, as Claude Code records it when a PR is opened. */
export interface PrLink {
  number: number;
  url: string | null;
  repository: string | null;
}

/** A PR as one batched read gives it: what the snapshot needs, and the head commit the cleanup needs. */
export interface PrDetails {
  lookup: PrLookup;
  /** The PR branch's head commit; null when GitHub gave none. */
  head: string | null;
}

export function findPr(options: FindPrOptions): PrLookup | null {
  const cwd = existsSync(options.cwd) ? options.cwd : process.cwd();
  return options.mode === 'watch' ? findWatched(options, cwd) : findSwept(options, cwd);
}

function findSwept(options: FindPrOptions, cwd: string): PrLookup | null {
  const known = options.known ?? null;
  const link = readPrLink(options.files);
  const number = link?.number ?? known?.number ?? null;

  if (number !== null) {
    const repo = link?.repository ?? options.repo;
    const viewed = viewPr(options, cwd, repo, number);
    // A number the snapshot found by branch may be a closed PR the branch has since replaced.
    if (viewed !== null && (link !== null || viewed.pr.state !== 'closed')) {
      return viewed;
    }
    if (link !== null || viewed === null) {
      return unread(known, link, number);
    }
  }

  if (options.branch === null) {
    return null;
  }
  const listed = gh(cwd, options.env, [
    'pr',
    'list',
    '--head',
    options.branch,
    '--state',
    'all',
    ...(options.repo === null ? [] : ['--repo', options.repo]),
    '--json',
    PR_FIELDS,
  ]);
  if (listed === null) {
    return null;
  }
  return preferredPr(parseMany(listed));
}

function findWatched(options: FindPrOptions, cwd: string): PrLookup | null {
  const known = options.known ?? null;
  const link = readPrLink(options.files);
  const hint = options.hint ?? null;
  const number = link?.number ?? hint?.number ?? null;
  if (number !== null) {
    // A snapshot with no state was made while GitHub couldn't answer, so that PR is asked about again.
    if (known?.number === number && known.state !== null) {
      return carried(known);
    }
    const repo = link?.repository ?? hint?.repository ?? options.repo;
    return viewPr(options, cwd, repo, number) ?? unread(known, link, number);
  }
  // Only the Review result lines say a PR exists: ask for it by its branch, once.
  if (hint !== null && known === null && options.branch !== null) {
    const viewed = gh(cwd, options.env, [
      'pr',
      'view',
      options.branch,
      ...(options.repo === null ? [] : ['--repo', options.repo]),
      '--json',
      PR_FIELDS,
    ]);
    return viewed === null ? null : parseOne(viewed);
  }
  return carried(known);
}

/** The Attempt's PR as its newest snapshot has it, with no commit list. */
function carried(known: PrSnapshot | null): PrLookup | null {
  return known === null ? null : { pr: known, commits: null };
}

/** GitHub could not be asked: what the snapshot already knew of that PR, else the transcript's link, with no state guessed. */
function unread(known: PrSnapshot | null, link: PrLink | null, number: number): PrLookup {
  if (known?.number === number) {
    return { pr: known, commits: null };
  }
  return { pr: { url: link?.url ?? null, number, state: null, mergedAt: null, mergeSha: null }, commits: null };
}

/** One PR by number: from the batch when it was read there, else on its own. Null when GitHub can't give it. */
function viewPr(options: FindPrOptions, cwd: string, repo: string | null, number: number): PrLookup | null {
  if (repo !== null && options.batch !== undefined) {
    const batched = options.batch.get(repo, number);
    if (batched !== undefined) {
      return batched === null ? null : batched.lookup;
    }
  }
  const viewed = gh(cwd, options.env, [
    'pr',
    'view',
    String(number),
    ...(repo === null ? [] : ['--repo', repo]),
    '--json',
    PR_FIELDS,
  ]);
  return viewed === null ? null : parseOne(viewed);
}

/** Whether Claude Code recorded opening a PR in any of these transcripts. */
export function hasPrLink(files: readonly TranscriptFile[]): boolean {
  return readPrLink(files) !== null;
}

/** The newest PR Claude Code recorded opening in these transcripts. */
export function prLinkOf(files: readonly TranscriptFile[]): PrLink | null {
  return readPrLink(files);
}

/**
 * The PRs of a whole sweep, read together: one aliased GraphQL query per repo, the way closed
 * issues are. A PR GitHub can't return is remembered as null, so nobody asks again.
 */
export class PrBatch {
  private readonly read = new Map<string, PrDetails | null>();

  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly cwd: string = process.cwd(),
  ) {}

  /** Reads every number not read yet, in one call (or one per hundred). */
  ensure(repo: string, numbers: readonly number[]): void {
    const missing = [...new Set(numbers)].filter((number) => !this.read.has(key(repo, number)));
    for (let from = 0; from < missing.length; from += BATCH_SIZE) {
      const chunk = missing.slice(from, from + BATCH_SIZE);
      for (const number of chunk) {
        this.read.set(key(repo, number), null);
      }
      const repository = readRepository(repo, prsQuery(chunk), this.env, this.cwd);
      if (repository === null) continue;
      for (const number of chunk) {
        const entry = repository[`pr${number}`];
        if (typeof entry === 'object' && entry !== null) {
          this.read.set(key(repo, number), fromGraphqlPr(record(entry)));
        }
      }
    }
  }

  /** Undefined when this PR was never asked about; null when GitHub couldn't give it. */
  get(repo: string, number: number): PrDetails | null | undefined {
    return this.read.get(key(repo, number));
  }
}

/** How many PRs one query asks for, so its text stays well under the OS's argument limit. */
const BATCH_SIZE = 100;

function key(repo: string, number: number): string {
  return `${repo}#${number}`;
}

function prsQuery(numbers: readonly number[]): string {
  const selections = numbers.map(
    (number) =>
      `pr${number}: pullRequest(number: ${number}) { number url state mergedAt mergeCommit { oid } headRefOid commits(first: 100) { nodes { commit { oid messageHeadline messageBody } } } }`,
  );
  return `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${selections.join(' ')} } }`;
}

/** A PR as GraphQL gives it, rewritten as `gh pr view --json` does. */
function fromGraphqlPr(pr: Record<string, unknown>): PrDetails | null {
  const nodes = record(pr['commits'])['nodes'];
  const lookup = prLookup({
    ...pr,
    commits: Array.isArray(nodes) ? nodes.map((node) => record(record(node)['commit'])) : undefined,
  });
  return lookup === null ? null : { lookup, head: stringOrNull(pr['headRefOid']) };
}

/** Reads the newest `pr-link` record from the Attempt's transcripts. */
function readPrLink(files: readonly TranscriptFile[]): PrLink | null {
  let found: { link: PrLink; at: string } | null = null;
  for (const file of files) {
    for (const row of parseJsonLines(file.content)) {
      if (row['type'] !== 'pr-link') continue;
      const link = prLinkFrom(row);
      if (link === null) continue;
      const at = typeof row['timestamp'] === 'string' ? row['timestamp'] : '';
      if (found === null || at >= found.at) {
        found = { link, at };
      }
    }
  }
  return found?.link ?? null;
}

function prLinkFrom(row: Record<string, unknown>): PrLink | null {
  const number = typeof row['prNumber'] === 'number' ? row['prNumber'] : null;
  if (number === null || !Number.isInteger(number) || number <= 0) {
    return null;
  }
  return {
    number,
    url: stringOrNull(row['prUrl']),
    repository: stringOrNull(row['prRepository']),
  };
}

/** Runs a `gh pr` command, returning its stdout or null when it could not answer. */
function gh(cwd: string, env: NodeJS.ProcessEnv, args: string[]): string | null {
  const result = tryRunGh(args, { cwd, env, timeoutMs: 60_000 });
  return result === null ? null : result.stdout;
}

function parseOne(text: string): PrLookup | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? prLookup(parsed) : null;
  } catch {
    return null;
  }
}

function parseMany(text: string): PrLookup[] {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((entry) => prLookup(entry)).filter((lookup): lookup is PrLookup => lookup !== null);
  } catch {
    return [];
  }
}

/** The first PR `gh pr list` gave, preferring one that is open or merged over an older closed one. */
function preferredPr(lookups: readonly PrLookup[]): PrLookup | null {
  if (lookups.length === 0) return null;
  return (
    lookups.find((lookup) => lookup.pr.state === 'open' || lookup.pr.state === 'merged') ?? lookups[0] ?? null
  );
}

function prLookup(value: unknown): PrLookup | null {
  const entry = record(value);
  const number = typeof entry['number'] === 'number' ? entry['number'] : null;
  if (number === null || !Number.isInteger(number)) {
    return null;
  }

  return {
    pr: {
      url: stringOrNull(entry['url']),
      number,
      state: typeof entry['state'] === 'string' ? entry['state'].toLowerCase() : null,
      mergedAt: stringOrNull(entry['mergedAt']),
      mergeSha: stringOrNull(record(entry['mergeCommit'])['oid']),
    },
    commits: commitsOf(entry['commits']),
  };
}

/** A PR's commits as `gh` lists them; null when the field wasn't returned. */
function commitsOf(value: unknown): Commit[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const commits: Commit[] = [];
  for (const item of value) {
    const entry = record(item);
    const sha = stringOrNull(entry['oid']);
    if (sha === null) continue;
    const message = joinMessage(stringOrNull(entry['messageHeadline']), stringOrNull(entry['messageBody']));
    commits.push({ sha, message });
  }
  return commits;
}

const ELLIPSIS = '\u2026';

/**
 * A commit's whole message from GitHub's headline and body. GitHub cuts a long subject short,
 * ending the headline with "…" and starting the body with "…" and the rest of the subject.
 */
function joinMessage(headline: string | null, body: string | null): string {
  if (headline?.endsWith(ELLIPSIS) && body?.startsWith(ELLIPSIS)) {
    return headline.slice(0, -1) + body.slice(1);
  }
  return [headline, body].filter((part) => part !== null && part !== '').join('\n\n');
}
