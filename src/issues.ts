import { routeChoice, type Config, type RouteChoice } from './config.js';
import { CphError } from './errors.js';
import { runCommand } from './exec.js';
import { parseJsonOutput, record } from './json.js';
import { labelNames } from './orca.js';
import type { BuildKind } from './pending.js';
import { isUnscored, pickTier, scoreFromLabels, type Size } from './router.js';

/** The page's columns: what an open issue needs next. */
export interface IssueGroups {
  repo: string;
  /** Unlabelled (no triage role), `needs-triage` or `needs-info`. */
  triage: IssueSummary[];
  /** `ready-for-agent`. */
  ready: ReadyTicket[];
  /** `wayfinder:map`, each with its open tickets. */
  maps: WayfinderMap[];
}

/** A wayfinder map and its open child tickets, each of which the page can Grill. */
export interface WayfinderMap extends IssueSummary {
  tickets: IssueSummary[];
}

export interface IssueSummary {
  number: number;
  title: string;
  url: string;
  labels: string[];
}

/** An issue labelled ready for an agent: a Ticket waiting for its first Build Attempt. */
export interface ReadyTicket extends IssueSummary {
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

interface OpenIssue extends IssueSummary {
  /** The parent issue's number, for a sub-issue. */
  parent: number | null;
  blockedBy: { nodes: Array<{ number: number; title: string; state: string }>; totalCount: number };
}

const ISSUE_LIMIT = 500;

/** The triage roles (see docs/agents/triage-labels.md) plus the wayfinder map label. */
const LABELS = {
  map: 'wayfinder:map',
  ready: 'ready-for-agent',
  bug: 'bug',
  triage: ['needs-triage', 'needs-info'],
  /** Issues with these need nothing from the page, so they are left off it. */
  hidden: ['ready-for-human', 'wontfix'],
} as const;

/** The repo's open issues, read through `gh` and grouped by what they need. */
export function readIssueGroups(
  repo: string,
  config: Config,
  env: NodeJS.ProcessEnv,
  cwd: string,
): IssueGroups {
  return groupIssues(repo, readOpenIssues(repo, env, cwd), config);
}

function groupIssues(repo: string, issues: readonly OpenIssue[], config: Config): IssueGroups {
  const groups: IssueGroups = { repo, triage: [], ready: [], maps: [] };
  const maps = new Map<number, WayfinderMap>();
  for (const issue of issues) {
    if (issue.labels.some((label) => label.toLowerCase() === LABELS.map)) {
      maps.set(issue.number, { number: issue.number, title: issue.title, url: issue.url, labels: issue.labels, tickets: [] });
    }
  }
  for (const issue of issues) {
    const labels = issue.labels.map((label) => label.toLowerCase());
    const summary: IssueSummary = {
      number: issue.number,
      title: issue.title,
      url: issue.url,
      labels: issue.labels,
    };
    const has = (names: readonly string[]): boolean => labels.some((label) => names.includes(label));
    const map = issue.parent === null ? undefined : maps.get(issue.parent);
    if (has([LABELS.map])) {
      groups.maps.push(maps.get(issue.number)!);
    } else if (map !== undefined) {
      // A map's child is a wayfinder ticket: it is worked by Planning, never triaged or built.
      map.tickets.push(summary);
    } else if (has(LABELS.triage)) {
      groups.triage.push(summary);
    } else if (has([LABELS.ready])) {
      groups.ready.push(readyTicket(summary, issue, config));
    } else if (!has(LABELS.hidden)) {
      groups.triage.push(summary);
    }
  }
  return groups;
}

function readyTicket(summary: IssueSummary, issue: OpenIssue, config: Config): ReadyTicket {
  const score = scoreFromLabels(issue.labels);
  const tier = pickTier(config, score);
  const open = issue.blockedBy.nodes
    .filter((blocker) => blocker.state.toUpperCase() !== 'CLOSED')
    .map(({ number, title }) => ({ number, title }));
  // gh returns only the first page of blockers; any beyond it can't be shown as closed.
  const complete = issue.blockedBy.totalCount <= issue.blockedBy.nodes.length;
  return {
    ...summary,
    score: { size: score.size, verifiable: score.verifiable, unscored: isUnscored(score) },
    kinds: issue.labels.some((label) => label.toLowerCase() === LABELS.bug)
      ? ['diagnose', 'implement']
      : ['implement', 'diagnose'],
    startingTier: { name: tier.name, route: routeChoice(tier) },
    blockers: { allClosed: complete && open.length === 0, open },
  };
}

function readOpenIssues(repo: string, env: NodeJS.ProcessEnv, cwd: string): OpenIssue[] {
  const result = runCommand(
    'gh',
    [
      'issue',
      'list',
      '--repo',
      repo,
      '--state',
      'open',
      '--limit',
      String(ISSUE_LIMIT),
      '--json',
      'number,title,url,labels,blockedBy,parent',
    ],
    { cwd, env, timeoutMs: 60_000 },
  );

  const parsed = parseJsonOutput(result.stdout, `gh issue list --repo ${repo}`);
  if (!Array.isArray(parsed)) {
    throw new CphError(`gh issue list --repo ${repo} did not return a list`);
  }

  return parsed
    .map((entry) => openIssue(record(entry)))
    .filter((issue): issue is OpenIssue => issue !== null)
    .sort((a, b) => a.number - b.number);
}

function openIssue(issue: Record<string, unknown>): OpenIssue | null {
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
