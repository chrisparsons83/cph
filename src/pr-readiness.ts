/**
 * PR readiness: whether the open PR on a Ticket's card can be merged now, and why not. It is
 * worked out on every read from what GitHub says and from the Ticket's work in flight, never
 * stored, and never moves the Ticket stage.
 */

import { captureGh } from './gh.js';
import { record, stringOrNull } from './json.js';

/** What GitHub says about a PR that decides its readiness, as GraphQL spells it. */
export interface PrFacts {
  /** `OPEN`, `MERGED` or `CLOSED`. */
  state: string;
  /** The last commit's check rollup; null for a PR with no checks. */
  ci: string | null;
  mergeable: string;
  mergeState: string;
  /** Null when no review is asked for and none was given. */
  reviewDecision: string | null;
  draft: boolean;
  unresolvedThreads: number;
  /** The base branch's name. */
  baseRef: string;
}

/** Whether any of the Ticket's Attempts, and any of its Reviews, is In flight and not Finished. */
export interface PrWork {
  attempt: boolean;
  review: boolean;
}

/**
 * `attempt`: a PR a Refresh collects, being an unSettled Attempt's. `linked`: one it doesn't, a
 * Linked PR or a Settled Attempt's.
 */
export type PrSource = 'attempt' | 'linked';

/** `merged` and `closed` are what GitHub says of a PR cph hasn't collected as such yet. */
export type PrReadinessVerdict = 'merged' | 'closed' | 'blocked' | 'waiting' | 'ready' | 'unknown';

export interface PrReadiness {
  verdict: PrReadinessVerdict;
  /** Every reason at the verdict's level, in order, as the page words them; never empty. */
  reasons: string[];
  /** Null when `unknown`. */
  facts: PrFacts | null;
}

/**
 * The verdict on one PR, the first level that applies. `facts` is null when GitHub couldn't be
 * asked or didn't answer for the PR. Null for a Linked PR that is merged or closed.
 */
export function judgePr(facts: PrFacts | null, work: PrWork, source: PrSource): PrReadiness | null {
  if (facts === null) {
    return { verdict: 'unknown', reasons: ['PR status unknown'], facts };
  }
  const verdict = (name: PrReadinessVerdict, reasons: string[]): PrReadiness => ({ verdict: name, reasons, facts });

  if (facts.state !== 'OPEN') {
    // A Refresh would never clear it from a Linked PR.
    if (source === 'linked') return null;
    return facts.state === 'MERGED' ? verdict('merged', ['Merged on GitHub']) : verdict('closed', ['Closed on GitHub']);
  }

  const threads = facts.unresolvedThreads;
  const blocked = thoseThatHold([
    [facts.ci === 'FAILURE' || facts.ci === 'ERROR', 'CI failed'],
    [facts.mergeable === 'CONFLICTING', 'Conflicts'],
    [facts.reviewDecision === 'CHANGES_REQUESTED', 'Changes requested'],
    [threads > 0, `${threads} unresolved ${threads === 1 ? 'thread' : 'threads'}`],
    [facts.draft, 'Draft'],
  ]);
  const waiting = thoseThatHold([
    [facts.ci === 'PENDING' || facts.ci === 'EXPECTED', 'CI running'],
    [facts.mergeable === 'UNKNOWN', 'Checking for conflicts'],
    [work.attempt, 'Attempt in flight'],
    [work.review, 'Review in flight'],
  ]);
  // GitHub's own refusal is only worth saying when nothing above accounts for it.
  if (blocked.length === 0 && waiting.length === 0) {
    if (facts.mergeState === 'BLOCKED') blocked.push('GitHub blocks the merge');
    if (facts.mergeState === 'BEHIND') blocked.push(`Behind ${facts.baseRef}`);
  }

  if (blocked.length > 0) return verdict('blocked', blocked);
  if (waiting.length > 0) return verdict('waiting', waiting);
  return verdict('ready', ['Ready to merge']);
}

function thoseThatHold(checks: ReadonlyArray<[holds: boolean, reason: string]>): string[] {
  return checks.flatMap(([holds, reason]) => (holds ? [reason] : []));
}

/** One PR, by the repo it lives in and its number. */
export interface PrRef {
  repo: string;
  number: number;
}

/** The same for one PR however its repo is cased. */
export function prKey({ repo, number }: PrRef): string {
  return `${repo.toLowerCase()}#${number}`;
}

const PR_URL = /^https?:\/\/[^/]+\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/;

/** A PR from its URL, which may name another repo, else as `number` in `repo`; null with neither. */
export function prRef(repo: string, { number, url }: { number: number | null; url: string | null }): PrRef | null {
  const found = url === null ? null : PR_URL.exec(url);
  if (found !== null) {
    return { repo: found[1]!, number: Number(found[2]) };
  }
  return number === null ? null : { repo, number };
}

const FRAGMENT = [
  'fragment readiness on PullRequest {',
  'state isDraft mergeable mergeStateStatus reviewDecision baseRefName',
  'reviewThreads(first: 100) { nodes { isResolved } }',
  'commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }',
  '}',
].join(' ');

/**
 * What GitHub says of every PR in `prs`, by `prKey`, in one `gh api graphql` call across their
 * repos; null for a PR it doesn't find, and no entry for one it didn't answer for in full. Null
 * altogether when it didn't answer at all.
 */
export function readPrFacts(prs: readonly PrRef[], env: NodeJS.ProcessEnv, cwd: string): Map<string, PrFacts | null> | null {
  const byRepo = new Map<string, Set<number>>();
  for (const { repo, number } of prs) {
    byRepo.set(repo, (byRepo.get(repo) ?? new Set()).add(number));
  }
  const repos = [...byRepo].map(([repo, numbers], index) => ({ alias: `repo${index}`, repo, numbers: [...numbers] }));
  const selections = repos.map(({ alias, repo, numbers }) => {
    const [owner = '', name = ''] = repo.split('/');
    const asked = numbers.map((number) => `pr${number}: pullRequest(number: ${number}) { ...readiness }`);
    return `${alias}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${asked.join(' ')} }`;
  });
  const query = `query { ${selections.join(' ')} } ${FRAGMENT}`;
  // A PR gh can't resolve makes it exit non-zero with the others still printed.
  const { stdout } = captureGh(['api', 'graphql', '-f', `query=${query}`], { cwd, env, timeoutMs: 60_000 });
  let answer: Record<string, unknown> = {};
  try {
    answer = record(JSON.parse(stdout));
  } catch {
    // gh printed no JSON: it failed before GitHub answered.
  }
  const data = answer['data'];
  if (typeof data !== 'object' || data === null) {
    return null;
  }
  const failed = failuresOf(answer['errors']);
  const found = new Map<string, PrFacts | null>();
  for (const { alias, repo, numbers } of repos) {
    const repository = record(record(data)[alias]);
    for (const number of numbers) {
      if (!failed(alias, `pr${number}`)) {
        found.set(prKey({ repo, number }), factsOf(repository[`pr${number}`]));
      }
    }
  }
  return found;
}

/**
 * Whether any of GraphQL's `errors` left a PR's answer incomplete: one on it or on anything under
 * it, on its repository, or naming no path at all. A PR or repository GitHub just doesn't find is
 * an answer, not a failure.
 */
function failuresOf(errors: unknown): (repoAlias: string, prAlias: string) => boolean {
  const paths = (Array.isArray(errors) ? errors.map(record) : []).flatMap((error) => {
    const path: unknown[] = Array.isArray(error['path']) ? error['path'] : [];
    return error['type'] === 'NOT_FOUND' && path.length > 0 && path.length <= 2 ? [] : [path];
  });
  return (repoAlias, prAlias) =>
    paths.some(([repo, pr]) => (repo === undefined || repo === repoAlias) && (pr === undefined || pr === prAlias));
}

function factsOf(value: unknown): PrFacts | null {
  const pr = record(value);
  const state = stringOrNull(pr['state']);
  if (state === null) {
    return null;
  }
  const threads = record(pr['reviewThreads'])['nodes'];
  const commits = record(pr['commits'])['nodes'];
  const commit = record(Array.isArray(commits) ? commits[0] : null)['commit'];
  return {
    state,
    ci: stringOrNull(record(record(commit)['statusCheckRollup'])['state']),
    mergeable: stringOrNull(pr['mergeable']) ?? 'UNKNOWN',
    mergeState: stringOrNull(pr['mergeStateStatus']) ?? 'UNKNOWN',
    reviewDecision: stringOrNull(pr['reviewDecision']),
    draft: pr['isDraft'] === true,
    unresolvedThreads: Array.isArray(threads) ? threads.filter((thread) => record(thread)['isResolved'] === false).length : 0,
    baseRef: stringOrNull(pr['baseRefName']) ?? '',
  };
}
