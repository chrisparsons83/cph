import { routeChoice, type Config, type RouteChoice } from './config.js';
import { CphError } from './errors.js';
import { captureCommand, runCommand, tryRunCommand } from './exec.js';
import { parseJsonOutput, record } from './json.js';
import { labelNames } from './orca.js';
import type { BuildKind } from './pending.js';
import { isUnscored, pickTier, scoreFromLabels, type Size } from './router.js';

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
}

/** An issue that holds other work: a Wayfinder map or a spec. It is never a Ticket. */
export type ContainerKind = 'map' | 'spec';

/** What an issue's labels and sub-issues make of it, before any Attempt is looked at. */
export interface ClassifiedIssue {
  issue: Issue;
  /** Labelled `wayfinder:map` or `spec`, or with open sub-issues; null for anything else. */
  container: ContainerKind | null;
  /** Labelled `wayfinder:*`, or nested under an issue that is: Planning work, whatever else it says. */
  wayfinder: boolean;
  /** `wontfix` or `ready-for-human`: off the board unless it has an open Attempt. */
  hidden: boolean;
}

/** What a Ticket's labels and blockers say about building it. */
export interface TicketBuild {
  /** From the `size:*` and `verifiable:*` labels; Unscored unless both are present. */
  score: { size: Size | null; verifiable: boolean | null; unscored: boolean };
  /** The Build kinds the page offers, in button order: Diagnose leads on a `bug`. */
  kinds: BuildKind[];
  /** The Router's Starting Tier for an Implement Attempt. */
  startingTier: { name: string; route: RouteChoice };
  blockers: {
    /** True only when every blocking issue is known to be closed. */
    allClosed: boolean;
    open: Array<{ number: number; title: string }>;
  };
}

const ISSUE_LIMIT = 500;

const ISSUE_FIELDS = 'number,title,url,labels,blockedBy,parent';

/** `ISSUE_FIELDS` as GraphQL asks for them, with the page sizes `gh issue view` uses. Change the two together. */
const ISSUE_FRAGMENT = [
  'fragment issueFields on Issue {',
  'number title url',
  'labels(first: 100) { nodes { name } }',
  'parent { number }',
  'blockedBy(first: 50) { nodes { number title state } totalCount }',
  '}',
].join(' ');

/** The triage roles (see docs/agents/triage-labels.md) plus the labels that mark containers. */
const LABELS = {
  map: 'wayfinder:map',
  wayfinderPrefix: 'wayfinder:',
  spec: 'spec',
  ready: 'ready-for-agent',
  bug: 'bug',
  triage: ['needs-triage', 'needs-info'],
  /** Issues with these need nothing from the page, so they are left off it. */
  hidden: ['ready-for-human', 'wontfix'],
} as const;

/** Sorts each issue among the others: which hold work, which are Wayfinder work, which are hidden. */
export function classifyIssues(issues: readonly Issue[]): ClassifiedIssue[] {
  const byNumber = new Map(issues.map((issue) => [issue.number, issue]));
  const parents = new Set(issues.map((issue) => issue.parent));
  const inWayfinder = (issue: Issue): boolean => {
    const seen = new Set<number>();
    for (let current: Issue | undefined = issue; current !== undefined && !seen.has(current.number); ) {
      if (lowered(current.labels).some((label) => label.startsWith(LABELS.wayfinderPrefix))) {
        return true;
      }
      seen.add(current.number);
      current = current.parent === null ? undefined : byNumber.get(current.parent);
    }
    return false;
  };

  return issues.map((issue) => {
    const labels = lowered(issue.labels);
    const wayfinder = inWayfinder(issue);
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

/** The map an issue is, or the map it sits directly under; null for anything else. */
function mapRefOf(
  repo: string,
  issue: Issue,
  issues: ReadonlyMap<number, Issue>,
  parents: ReadonlyMap<number, Issue>,
): MapRef | null {
  if (isWayfinderMap(issue)) {
    return { map: `${repo}#${issue.number}`, title: issue.title };
  }
  if (issue.parent === null) {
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
  const open = issue.blockedBy.nodes
    .filter((blocker) => blocker.state.toUpperCase() !== 'CLOSED')
    .map(({ number, title }) => ({ number, title }));
  // gh returns only the first page of blockers; any beyond it can't be shown as closed.
  const complete = issue.blockedBy.totalCount <= issue.blockedBy.nodes.length;
  return {
    score: { size: score.size, verifiable: score.verifiable, unscored: isUnscored(score) },
    kinds: lowered(issue.labels).includes(LABELS.bug) ? ['diagnose', 'implement'] : ['implement', 'diagnose'],
    startingTier: { name: tier.name, route: routeChoice(tier) },
    blockers: { allClosed: complete && open.length === 0, open },
  };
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
  const [owner = '', name = ''] = repo.split('/');
  const variables = ['-f', `owner=${owner}`, '-f', `name=${name}`];
  let parsed: unknown;
  try {
    // One number gh can't resolve makes it exit non-zero, with the others still printed.
    const result = captureCommand('gh', ['api', 'graphql', ...variables, '-f', `query=${issuesQuery(numbers)}`], {
      cwd,
      env,
      timeoutMs: 60_000,
    });
    parsed = parseJsonOutput(result.stdout, `gh api graphql for ${repo}`);
  } catch {
    return found;
  }
  const repository = record(record(record(parsed)['data'])['repository']);
  for (const number of numbers) {
    const issue = fromGraphqlIssue(repository[graphqlAlias(number)]);
    if (issue !== null) {
      found.set(number, issue);
    }
  }
  return found;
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
  return toIssue({ ...issue, labels: Array.isArray(labels) ? labels : [] });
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
  };
}

function lowered(labels: readonly string[]): string[] {
  return labels.map((label) => label.toLowerCase());
}
