import { routeChoice, type Config, type RouteChoice } from './config.js';
import { CphError, NotFound } from './errors.js';
import { captureCommand, runCommand, tryRunCommand } from './exec.js';
import { parseJsonOutput, record, stringOrNull } from './json.js';
import { labelNames, readIssue } from './orca.js';
import { isUnscored, pickTier, scoreFromLabels, scoreLabelDiff, type CompleteScore, type Size } from './router.js';

export interface IssueSummary {
  number: number;
  title: string;
  url: string;
  labels: string[];
}

/** An issue as `gh` reports it, with what links it to other issues. */
export interface Issue extends IssueSummary {
  /** The parent issue's number, for a sub-issue. */
  parent: number | null;
  blockedBy: { nodes: Array<{ number: number; title: string; state: string }>; totalCount: number };
  /** Its Linked PRs, in the order GitHub gives them. Display only: they never move a Ticket stage. */
  linkedPrs: LinkedPr[];
  /** How many of its sub-issues are closed. */
  closedSubIssues: number;
  /** Open or closed, where the read asked for it (the batched GraphQL read does). */
  state?: IssueState;
}

/** An issue's state as GitHub spells it. Closed covers both completed and not planned. */
export type IssueState = 'OPEN' | 'CLOSED';

/** A PR as GitHub has it. Title and state only where the read asked for them. */
export interface PrSummary {
  number: number;
  url: string | null;
  title: string | null;
  state: PrState | null;
}

/** A PR's state as GitHub spells it. */
export type PrState = 'OPEN' | 'MERGED' | 'CLOSED';

/** A Linked PR: one GitHub links to an issue as closing it. */
export type LinkedPr = PrSummary;

/** An issue that holds other work: a Wayfinder map or a spec. It is never a Ticket. */
export type ContainerKind = 'map' | 'spec';

/** What an issue's labels and sub-issues make of it, before any Attempt is looked at. */
export interface ClassifiedIssue {
  issue: Issue;
  /** Labelled `wayfinder:map` or `spec`, or with open sub-issues; null for anything else. */
  container: ContainerKind | null;
  /** Labelled `wayfinder:*` itself: Planning work, whatever else it says. Its parent's labels never make it so. */
  wayfinder: boolean;
  /** `wontfix` or `ready-for-human`: off the board unless it has an open Attempt. */
  hidden: boolean;
}

/** What a Ticket's labels and blockers say about building it. */
export interface TicketBuild {
  /** From the `size:*` and `verifiable:*` labels; Unscored unless both are present. */
  score: { size: Size | null; verifiable: boolean | null; unscored: boolean };
  /** The Router's Starting Tier for an Implement Attempt. */
  startingTier: { name: string; route: RouteChoice };
  blockers: {
    /** True only when every blocking issue is known to be closed. */
    allClosed: boolean;
    open: Array<{ number: number; title: string }>;
  };
}

const ISSUE_LIMIT = 500;

const ISSUE_FIELDS = 'number,title,url,labels,blockedBy,parent,closedByPullRequestsReferences,subIssuesSummary';

/**
 * `ISSUE_FIELDS` as GraphQL asks for them, with the page sizes `gh issue view` uses, plus `state`.
 * Change the two together.
 */
const ISSUE_FRAGMENT = [
  'fragment issueFields on Issue {',
  'number title url state',
  'labels(first: 100) { nodes { name } }',
  'parent { number }',
  'blockedBy(first: 50) { nodes { number title state } totalCount }',
  'closedByPullRequestsReferences(first: 100) { nodes { number url } }',
  'subIssuesSummary { completed }',
  '}',
].join(' ');

/** The triage roles (see docs/agents/triage-labels.md) plus the labels that mark containers. */
const LABELS = {
  map: 'wayfinder:map',
  wayfinderPrefix: 'wayfinder:',
  spec: 'spec',
  ready: 'ready-for-agent',
  triage: ['needs-triage', 'needs-info'],
  /** Issues with these need nothing from the page, so they are left off it. */
  hidden: ['ready-for-human', 'wontfix'],
} as const;

/** Sorts each issue among the others: which hold work, which are Wayfinder work, which are hidden. */
export function classifyIssues(issues: readonly Issue[]): ClassifiedIssue[] {
  const parents = new Set(issues.map((issue) => issue.parent));
  return issues.map((issue) => {
    const labels = lowered(issue.labels);
    const wayfinder = isWayfinderWork(issue);
    let container: ContainerKind | null = null;
    if (labels.includes(LABELS.map)) {
      container = 'map';
    } else if (labels.includes(LABELS.spec)) {
      container = 'spec';
    } else if (parents.has(issue.number)) {
      container = wayfinder ? 'map' : 'spec';
    }
    return { issue, container, wayfinder, hidden: LABELS.hidden.some((name) => labels.includes(name)) };
  });
}

/** Whether the issue itself carries a `wayfinder:*` label. */
function isWayfinderWork(issue: Issue): boolean {
  return lowered(issue.labels).some((label) => label.startsWith(LABELS.wayfinderPrefix));
}

/** Whether the issue is labelled as a Wayfinder map. */
export function isWayfinderMap(issue: Issue): boolean {
  return lowered(issue.labels).includes(LABELS.map);
}

/** Where one session's issue sits: a Wayfinder map, or a Wayfinder ticket under one. */
export interface MapRef {
  /** `owner/repo#N` of the map. */
  map: string;
  title: string | null;
}

/**
 * The map each session's issue is or sits under, by `owner/repo#N`. Read through `gh`; an issue
 * `gh` can't give is simply absent, so its sessions stay in the Planning line alone.
 */
export function readSessionMaps(
  sessions: ReadonlyArray<{ repo: string | null; issue: number | null }>,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Map<string, MapRef> {
  const byRepo = new Map<string, Set<number>>();
  for (const session of sessions) {
    if (session.repo === null || session.issue === null) continue;
    const numbers = byRepo.get(session.repo) ?? new Set<number>();
    numbers.add(session.issue);
    byRepo.set(session.repo, numbers);
  }

  const refs = new Map<string, MapRef>();
  for (const [repo, numbers] of byRepo) {
    const issues = readIssuesByNumber(repo, [...numbers], env, cwd);
    const parentNumbers = new Set<number>();
    for (const issue of issues.values()) {
      if (issue.parent !== null && !issues.has(issue.parent)) {
        parentNumbers.add(issue.parent);
      }
    }
    const parents = readIssuesByNumber(repo, [...parentNumbers], env, cwd);
    for (const [number, issue] of issues) {
      const ref = mapRefOf(repo, issue, issues, parents);
      if (ref !== null) {
        refs.set(`${repo}#${number}`, ref);
      }
    }
  }
  return refs;
}

/** The map an issue is, or the map a Wayfinder ticket sits directly under; null for anything else, a Ticket under a map included. */
function mapRefOf(
  repo: string,
  issue: Issue,
  issues: ReadonlyMap<number, Issue>,
  parents: ReadonlyMap<number, Issue>,
): MapRef | null {
  if (isWayfinderMap(issue)) {
    return { map: `${repo}#${issue.number}`, title: issue.title };
  }
  if (issue.parent === null || !isWayfinderWork(issue)) {
    return null;
  }
  const parent = issues.get(issue.parent) ?? parents.get(issue.parent);
  return parent !== undefined && isWayfinderMap(parent)
    ? { map: `${repo}#${parent.number}`, title: parent.title }
    : null;
}


/** Whether the labels ask for Build: `ready-for-agent`, with no triage label saying otherwise. */
export function isReadyForBuild(labels: readonly string[]): boolean {
  const names = lowered(labels);
  return names.includes(LABELS.ready) && !LABELS.triage.some((name) => names.includes(name));
}

export function ticketBuild(issue: Issue, config: Config): TicketBuild {
  const score = scoreFromLabels(issue.labels);
  const tier = pickTier(config, score);
  return {
    score: { size: score.size, verifiable: score.verifiable, unscored: isUnscored(score) },
    startingTier: { name: tier.name, route: routeChoice(tier) },
    blockers: blockersOf(issue),
  };
}

/** The issue's open blockers, and whether every one is known to be closed. */
export function blockersOf(issue: Issue): TicketBuild['blockers'] {
  const open = issue.blockedBy.nodes
    .filter((blocker) => blocker.state.toUpperCase() !== 'CLOSED')
    .map(({ number, title }) => ({ number, title }));
  // gh returns only the first page of blockers; any beyond it can't be shown as closed.
  const complete = issue.blockedBy.totalCount <= issue.blockedBy.nodes.length;
  return { allClosed: complete && open.length === 0, open };
}

/**
 * Writes a Ticket's Size and Verifiable onto its issue as labels, taking off any score label that
 * says otherwise.
 */
export function writeScore(
  repo: string,
  number: number,
  score: CompleteScore,
  env: NodeJS.ProcessEnv,
  cwd: string,
): void {
  const { labels } = readIssue(repo, number, env, cwd);
  editScoreLabels(repo, number, scoreLabelDiff(labels, score), env, cwd);
}

/** Adds and removes an issue's score labels in one `gh issue edit`; nothing runs when both are empty. */
export function editScoreLabels(
  repo: string,
  number: number,
  { add, remove = [] }: { add: string[]; remove?: string[] },
  env: NodeJS.ProcessEnv,
  cwd: string,
): void {
  if (add.length === 0 && remove.length === 0) {
    return;
  }
  // `--add-label` fails on a label the repo doesn't have yet, so make sure each exists. gh
  // refuses to create one that already exists, which is fine.
  const ghOptions = { cwd, env, timeoutMs: 60_000 };
  for (const label of add) {
    tryRunCommand('gh', ['label', 'create', label, '--repo', repo], ghOptions);
  }
  const flags = [
    ...(add.length === 0 ? [] : ['--add-label', add.join(',')]),
    ...(remove.length === 0 ? [] : ['--remove-label', remove.join(',')]),
  ];
  runCommand('gh', ['issue', 'edit', String(number), '--repo', repo, ...flags], ghOptions);
}

/** The repo's open issues, by number, read through `gh`. */
export function readOpenIssues(repo: string, env: NodeJS.ProcessEnv, cwd: string): Issue[] {
  const result = runCommand(
    'gh',
    ['issue', 'list', '--repo', repo, '--state', 'open', '--limit', String(ISSUE_LIMIT), '--json', ISSUE_FIELDS],
    { cwd, env, timeoutMs: 60_000 },
  );

  const parsed = parseJsonOutput(result.stdout, `gh issue list --repo ${repo}`);
  if (!Array.isArray(parsed)) {
    throw new CphError(`gh issue list --repo ${repo} did not return a list`);
  }

  return parsed
    .map((entry) => toIssue(record(entry)))
    .filter((issue): issue is Issue => issue !== null)
    .sort((a, b) => a.number - b.number);
}

/** One issue whatever its state, or null when `gh` can't give it. */
export function readIssueByNumber(repo: string, number: number, env: NodeJS.ProcessEnv, cwd: string): Issue | null {
  const result = tryRunCommand('gh', ['issue', 'view', String(number), '--repo', repo, '--json', ISSUE_FIELDS], {
    cwd,
    env,
    timeoutMs: 60_000,
  });
  if (result === null) {
    return null;
  }
  return toIssue(record(parseJsonOutput(result.stdout, `gh issue view ${number}`)));
}

/**
 * Several issues whatever their state, in one `gh api graphql` call. Numbers `gh` can't give are
 * left out of the map, so the caller can fall back to what its event log recorded.
 */
export function readIssuesByNumber(
  repo: string,
  numbers: readonly number[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Map<number, Issue> {
  const found = new Map<number, Issue>();
  if (numbers.length === 0) {
    return found;
  }
  const repository = readRepository(repo, issuesQuery(numbers), env, cwd);
  if (repository === null) {
    return found;
  }
  for (const number of numbers) {
    const issue = fromGraphqlIssue(repository[graphqlAlias(number)]);
    if (issue !== null) {
      found.set(number, issue);
    }
  }
  return found;
}

/**
 * Each container's sub-issues, by number, in GitHub's sub-issue order (which `gh issue list` doesn't
 * give), in one `gh api graphql` call. A container GitHub can't give, or every one when the call
 * fails, is left out, so its children fall back to issue-number order.
 */
export function readSubIssueOrder(
  repo: string,
  containers: readonly number[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Map<number, number[]> {
  const found = new Map<number, number[]>();
  if (containers.length === 0) {
    return found;
  }
  const selections = containers.map(
    (number) => `${graphqlAlias(number)}: issue(number: ${number}) { number subIssues(first: 100) { nodes { number } } }`,
  );
  const repository = readRepository(
    repo,
    `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${selections.join(' ')} } }`,
    env,
    cwd,
  );
  if (repository === null) {
    return found;
  }
  for (const number of containers) {
    const nodes = record(record(repository[graphqlAlias(number)])['subIssues'])['nodes'];
    if (!Array.isArray(nodes)) continue;
    found.set(
      number,
      nodes.flatMap((node) => {
        const child = record(node)['number'];
        return typeof child === 'number' ? [child] : [];
      }),
    );
  }
  return found;
}

/**
 * Runs one aliased `gh api graphql` query for `repo`, handing back its repository object, or null
 * when gh couldn't answer at all. A number gh can't resolve makes it exit non-zero with the others
 * still printed, so a partial answer is kept.
 */
function readRepository(
  repo: string,
  query: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Record<string, unknown> | null {
  const [owner = '', name = ''] = repo.split('/');
  try {
    const result = captureCommand('gh', ['api', 'graphql', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `query=${query}`], {
      cwd,
      env,
      timeoutMs: 60_000,
    });
    const parsed = parseJsonOutput(result.stdout, `gh api graphql for ${repo}`);
    return record(record(record(parsed)['data'])['repository']);
  } catch {
    return null;
  }
}

/** How many of an issue's newest comments the Ticket detail page shows. */
export const COMMENT_LIMIT = 100;

/** One comment on an issue, as GitHub renders it. */
export interface IssueComment {
  /** Null for a deleted ("ghost") account. */
  author: string | null;
  createdAt: string;
  url: string;
  bodyHTML: string;
}

/** What the Ticket detail page shows of an issue: read live from GitHub, never stored. */
export interface IssueContent {
  number: number;
  url: string;
  /** `OPEN` or `CLOSED`. */
  state: string;
  /** The description as GitHub renders it, already sanitized by GitHub. */
  bodyHTML: string;
  /** The newest `COMMENT_LIMIT` comments, oldest first. */
  comments: IssueComment[];
  /** Every comment on the issue, including any older than those given. */
  commentCount: number;
  /** Every Linked PR, closed ones included. */
  linkedPrs: LinkedPr[];
  /** The PRs asked for by number (the Ticket's Attempts' PRs), as GitHub has them now; any GitHub can't find is left out. */
  attemptPrs: PrSummary[];
}

/**
 * One issue's description, newest comments and Linked PRs, plus the title and state of each PR in
 * `prNumbers`, in one `gh api graphql` call. NotFound when GitHub has no such issue; a CphError
 * when `gh` fails otherwise.
 */
export function readIssueContent(
  repo: string,
  number: number,
  env: NodeJS.ProcessEnv,
  cwd: string,
  prNumbers: readonly number[] = [],
): IssueContent {
  const [owner = '', name = ''] = repo.split('/');
  const query = [
    'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {',
    `issue: issue(number: ${number}) { number url state bodyHTML`,
    `comments(last: ${COMMENT_LIMIT}) { totalCount nodes { author { login } createdAt url bodyHTML } }`,
    'closedByPullRequestsReferences(first: 100, includeClosedPrs: true) { nodes { number title url state } }',
    '}',
    ...prNumbers.map((pr) => `pr${pr}: pullRequest(number: ${pr}) { number title url state }`),
    '} }',
  ].join(' ');
  const args = ['api', 'graphql', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `query=${query}`];
  const result = captureCommand('gh', args, { cwd, env, timeoutMs: 60_000 });
  let parsed: unknown = null;
  // Parsed by hand, not with parseJsonOutput: gh exits non-zero on any GraphQL error, yet a
  // NOT_FOUND for the issue (a 404) or for one asked-for PR (left out) still prints its data.
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    // gh printed no JSON: it failed before GitHub answered, which the status check reports.
  }
  const repository = record(record(record(parsed)['data'])['repository']);
  const issue = repository['issue'];
  if (typeof issue !== 'object' || issue === null) {
    const errors = record(parsed)['errors'];
    const notFound = Array.isArray(errors) ? errors.map(record).find((error) => error['type'] === 'NOT_FOUND') : undefined;
    if (notFound !== undefined) {
      // GitHub answers NOT_FOUND for a missing repo too; its path then stops at `repository`.
      const path = notFound['path'];
      const repoMissing = Array.isArray(path) && path.length === 1;
      throw new NotFound(repoMissing ? `no repo ${repo} on GitHub` : `no issue #${number} in ${repo}`);
    }
    const detail = (result.stderr || result.stdout).trim().split('\n')[0] ?? '';
    throw new CphError(`gh api graphql for ${repo}#${number} failed${detail === '' ? '' : `: ${detail}`}`);
  }
  const content = record(issue);
  const comments = record(content['comments']);
  const nodes = Array.isArray(comments['nodes']) ? comments['nodes'] : [];
  return {
    number,
    url: stringOr(content['url'], `https://github.com/${repo}/issues/${number}`),
    state: stringOr(content['state'], 'OPEN'),
    bodyHTML: stringOr(content['bodyHTML'], ''),
    comments: nodes.map((node) => {
      const entry = record(node);
      return {
        author: stringOrNull(record(entry['author'])['login']),
        createdAt: stringOr(entry['createdAt'], ''),
        url: stringOr(entry['url'], ''),
        bodyHTML: stringOr(entry['bodyHTML'], ''),
      };
    }),
    commentCount: typeof comments['totalCount'] === 'number' ? comments['totalCount'] : nodes.length,
    linkedPrs: linkedPrsOf(content['closedByPullRequestsReferences']),
    attemptPrs: linkedPrsOf(prNumbers.map((pr) => repository[`pr${pr}`])),
  };
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function prStateOf(value: unknown): PrState | null {
  return value === 'OPEN' || value === 'MERGED' || value === 'CLOSED' ? value : null;
}

/** One query asking for every number at once, each aliased so its answer can be told apart. */
function issuesQuery(numbers: readonly number[]): string {
  // The query travels as one argument, which the OS caps in size, so each number's share stays short.
  const selections = numbers.map((number) => `${graphqlAlias(number)}: issue(number: ${number}) { ...issueFields }`);
  const repository = `repository(owner: $owner, name: $name) { ${selections.join(' ')} }`;
  return `query($owner: String!, $name: String!) { ${repository} } ${ISSUE_FRAGMENT}`;
}

function graphqlAlias(number: number): string {
  return `issue${number}`;
}

/** One issue as GraphQL gives it, rewritten as `gh issue view --json` does, labels and all. */
function fromGraphqlIssue(value: unknown): Issue | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const issue = record(value);
  const labels = record(issue['labels'])['nodes'];
  const linked = record(issue['closedByPullRequestsReferences'])['nodes'];
  return toIssue({
    ...issue,
    labels: Array.isArray(labels) ? labels : [],
    closedByPullRequestsReferences: Array.isArray(linked) ? linked : [],
  });
}

function toIssue(issue: Record<string, unknown>): Issue | null {
  const number = issue['number'];
  if (typeof number !== 'number') {
    return null;
  }
  const labels = labelNames(issue['labels']);
  const parent = record(issue['parent'])['number'];
  const blockedBy = record(issue['blockedBy']);
  const nodes = Array.isArray(blockedBy['nodes'])
    ? blockedBy['nodes'].map((node) => {
        const blocker = record(node);
        return {
          number: typeof blocker['number'] === 'number' ? blocker['number'] : 0,
          title: typeof blocker['title'] === 'string' ? blocker['title'] : '',
          state: typeof blocker['state'] === 'string' ? blocker['state'] : 'OPEN',
        };
      })
    : [];
  const closedSubIssues = record(issue['subIssuesSummary'])['completed'];
  return {
    number,
    title: typeof issue['title'] === 'string' ? issue['title'] : '',
    url: typeof issue['url'] === 'string' ? issue['url'] : '',
    labels,
    parent: typeof parent === 'number' ? parent : null,
    blockedBy: {
      nodes,
      totalCount: typeof blockedBy['totalCount'] === 'number' ? blockedBy['totalCount'] : nodes.length,
    },
    linkedPrs: linkedPrsOf(issue['closedByPullRequestsReferences']),
    closedSubIssues: typeof closedSubIssues === 'number' ? closedSubIssues : 0,
    ...(issue['state'] === 'OPEN' || issue['state'] === 'CLOSED' ? { state: issue['state'] } : {}),
  };
}

/** PRs from a list, or from GraphQL's nodes (as `closedByPullRequestsReferences` gives them); any without a number are dropped. */
export function linkedPrsOf(value: unknown): PrSummary[] {
  const entries = Array.isArray(value) ? value : record(value)['nodes'];
  if (!Array.isArray(entries)) {
    return [];
  }
  return entries.flatMap((entry) => {
    const pr = record(entry);
    const number = pr['number'];
    if (typeof number !== 'number') {
      return [];
    }
    return [
      {
        number,
        url: stringOrNull(pr['url']),
        title: stringOrNull(pr['title']),
        state: prStateOf(pr['state']),
      },
    ];
  });
}

function lowered(labels: readonly string[]): string[] {
  return labels.map((label) => label.toLowerCase());
}
