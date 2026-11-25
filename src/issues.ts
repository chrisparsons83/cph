import { routeChoice, type Config, type RouteChoice } from './config.js';
import { CphError } from './errors.js';
import { runCommand, tryRunCommand } from './exec.js';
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
    return { issue, container, wayfinder, hidden: labels.some((label) => oneOf(LABELS.hidden, label)) };
  });
}

/** Whether the labels ask for Build: `ready-for-agent`, with no triage label saying otherwise. */
export function isReadyForBuild(labels: readonly string[]): boolean {
  const names = lowered(labels);
  return names.includes(LABELS.ready) && !names.some((label) => oneOf(LABELS.triage, label));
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

function oneOf(names: readonly string[], label: string): boolean {
  return names.includes(label);
}
