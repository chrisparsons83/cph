import { CphError } from './errors.js';
import { captureGh } from './gh.js';
import { record, stringOrNull } from './json.js';

/**
 * Outside PRs: every open PR in one of Orca's Projects that the human did not write. They are
 * read with one GitHub search, and their group, chips and verdict are worked out from it on every
 * read and never stored.
 */

/** Where an Outside PR sits on the PRs page. */
export type OutsidePrGroup = 'needs-review' | 'waiting' | 'drafts-and-bots';

/** The state of a counting review: a GitHub PR review, not a cph Review. */
export type GithubReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED';

export interface OutsidePr {
  repo: string;
  number: number;
  title: string;
  url: string;
  /** Null for a deleted ("ghost") account. */
  author: string | null;
  bot: boolean;
  draft: boolean;
  additions: number;
  deletions: number;
  /** The head commit's CI rollup (`SUCCESS`, `FAILURE`, `PENDING`…), or null when it has no checks. */
  ci: string | null;
  updatedAt: string;
  /** The PR's head branch, as named in the repo it comes from. */
  headRef: string;
  /** The PR's head commit. */
  head: string;
  /** A cross-repository PR: its head lives in someone else's fork. */
  fork: boolean;
  /** My review is requested now. */
  requested: boolean;
  /** I have an unsubmitted (`PENDING`) review on it. */
  draftReview: boolean;
  /** My newest counting review's state, or null when I have none. */
  verdict: GithubReviewState | null;
  /** I have a counting review on it, on any commit. */
  reviewed: boolean;
  group: OutsidePrGroup;
}

export interface OutsidePrRead {
  /** Needs review first (requested, then oldest update), then Waiting on author, then Drafts and bots. */
  prs: OutsidePr[];
  /** How many PRs the search matched; more than `prs` holds when the list was cut off. */
  total: number;
  /** When GitHub was asked. */
  readAt: string;
}

/** How many PRs one search gives. With three connections under each, this keeps the query at one rate-limit point. */
export const OUTSIDE_PR_LIMIT = 40;

const QUERY = [
  'query($q: String!) { search(type: ISSUE, query: $q, first: ' + String(OUTSIDE_PR_LIMIT) + ') { issueCount nodes { ... on PullRequest {',
  'number title url isDraft updatedAt additions deletions isCrossRepository headRefName headRefOid',
  'repository { nameWithOwner } author { __typename login }',
  'commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }',
  'reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } } } }',
  'reviews(last: 50) { nodes { state body submittedAt viewerDidAuthor commit { oid } } }',
  '} } } viewer { login } }',
].join(' ');

/** The search over every Project, and the query it runs in. */
export function outsidePrsQuery(repos: readonly string[]): { search: string; query: string } {
  return {
    search: ['is:pr is:open archived:false -author:@me', ...repos.map((repo) => `repo:${repo}`)].join(' '),
    query: QUERY,
  };
}

/** Reads every Outside PR across `repos` with one `gh api graphql` search. No repos, no call. */
export function readOutsidePrs(repos: readonly string[], env: NodeJS.ProcessEnv, cwd: string): OutsidePrRead {
  const now = new Date();
  if (repos.length === 0) {
    return { prs: [], total: 0, readAt: now.toISOString() };
  }
  const { search, query } = outsidePrsQuery(repos);
  const result = captureGh(['api', 'graphql', '-f', `q=${search}`, '-f', `query=${query}`], { cwd, env, timeoutMs: 60_000 });
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    // Reported below.
  }
  if (result.status !== 0 && record(record(parsed)['data'])['search'] === undefined) {
    const detail = (result.stderr || result.stdout).trim().split('\n')[0] ?? '';
    throw new CphError(`gh api graphql search for Outside PRs failed${detail === '' ? '' : `: ${detail}`}`);
  }
  return outsidePrsFrom(parsed, now);
}

/** Pure: the search's answer, grouped and sorted. */
export function outsidePrsFrom(answer: unknown, readAt: Date): OutsidePrRead {
  const data = record(record(answer)['data']);
  const viewer = stringOrNull(record(data['viewer'])['login']);
  const search = record(data['search']);
  const nodes = Array.isArray(search['nodes']) ? search['nodes'] : [];
  const prs = nodes.flatMap((node) => {
    const pr = outsidePrOf(record(node), viewer);
    return pr === null ? [] : [pr];
  });
  return {
    prs: prs.sort(pageOrder),
    total: typeof search['issueCount'] === 'number' ? search['issueCount'] : prs.length,
    readAt: readAt.toISOString(),
  };
}

const GROUP_ORDER: Record<OutsidePrGroup, number> = { 'needs-review': 0, waiting: 1, 'drafts-and-bots': 2 };

function pageOrder(left: OutsidePr, right: OutsidePr): number {
  return (
    GROUP_ORDER[left.group] - GROUP_ORDER[right.group] ||
    (left.group === 'needs-review' ? Number(right.requested) - Number(left.requested) : 0) ||
    left.updatedAt.localeCompare(right.updatedAt) ||
    left.repo.localeCompare(right.repo) ||
    left.number - right.number
  );
}

/** One of my GitHub reviews on the PR. */
interface GithubReview {
  state: string;
  body: string;
  submittedAt: string;
  commit: string | null;
}

function outsidePrOf(node: Record<string, unknown>, viewer: string | null): OutsidePr | null {
  const number = node['number'];
  const repo = stringOrNull(record(node['repository'])['nameWithOwner']);
  if (typeof number !== 'number' || repo === null) {
    return null;
  }
  const author = record(node['author']);
  const login = stringOrNull(author['login']);
  const bot = author['__typename'] === 'Bot' || (login?.endsWith('[bot]') ?? false);
  const draft = node['isDraft'] === true;
  const head = stringOrNull(node['headRefOid']) ?? '';
  const mine = nodesOf(node['reviews'])
    .filter((entry) => entry['viewerDidAuthor'] === true)
    .map((entry): GithubReview => ({
      state: stringOrNull(entry['state']) ?? '',
      body: stringOrNull(entry['body']) ?? '',
      submittedAt: stringOrNull(entry['submittedAt']) ?? '',
      commit: stringOrNull(record(entry['commit'])['oid']),
    }));
  const newest = mine
    .filter(isCountingReview)
    .reduce<GithubReview | null>((found, entry) => (found === null || entry.submittedAt >= found.submittedAt ? entry : found), null);
  const requested =
    viewer !== null &&
    nodesOf(node['reviewRequests']).some((request) => stringOrNull(record(request['requestedReviewer'])['login']) === viewer);
  const needsReview = newest === null || newest.commit !== head || requested;
  const rollup = record(nodesOf(node['commits'])[0]?.['commit'])['statusCheckRollup'];
  return {
    repo,
    number,
    title: stringOrNull(node['title']) ?? '',
    url: stringOrNull(node['url']) ?? `https://github.com/${repo}/pull/${number}`,
    author: login,
    bot,
    draft,
    additions: numberOr(node['additions']),
    deletions: numberOr(node['deletions']),
    ci: stringOrNull(record(rollup)['state']),
    updatedAt: stringOrNull(node['updatedAt']) ?? '',
    headRef: stringOrNull(node['headRefName']) ?? '',
    head,
    fork: node['isCrossRepository'] === true,
    requested,
    draftReview: mine.some((entry) => entry.state === 'PENDING'),
    verdict: newest === null ? null : (newest.state as GithubReviewState),
    reviewed: newest !== null,
    group: draft || bot ? 'drafts-and-bots' : needsReview ? 'needs-review' : 'waiting',
  };
}

/**
 * A counting review is one I submitted that approves, requests changes, or comments with a
 * summary. A thread reply or a lone line comment is an empty-bodied `COMMENTED` review, and a
 * `PENDING` one isn't submitted.
 */
function isCountingReview(review: GithubReview): boolean {
  return (
    review.state === 'APPROVED' ||
    review.state === 'CHANGES_REQUESTED' ||
    (review.state === 'COMMENTED' && review.body.trim() !== '')
  );
}

function nodesOf(connection: unknown): Array<Record<string, unknown>> {
  const nodes = record(connection)['nodes'];
  return Array.isArray(nodes) ? nodes.map(record) : [];
}

function numberOr(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}
