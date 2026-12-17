import { canonical } from './attempt.js';
import { configFromEnv } from './config.js';
import { CphError } from './errors.js';
import { runCommand } from './exec.js';
import { requireFirstCommit } from './git.js';
import { parseJsonOutput, record, stringOrNull } from './json.js';
import { orcaAgentFor } from './launch.js';
import { listProjects, localPath, orcaCommand, type Project } from './orca.js';
import {
  deletePendingLaunch,
  isPlanningRecord,
  pendingKeys,
  pendingLaunchKey,
  pendingWorktreeKey,
  readPendingLaunch,
  writePendingLaunch,
  type PendingSession,
  type PlanningKind,
} from './pending.js';
import { project as projectEvents } from './projection.js';
import { EventStore } from './store.js';

/** A Planning session the planner can't start as asked. */
export class NotPlannable extends CphError {}

/** The page's Planning buttons. */
export type PlanningButton = 'grill' | 'grill-issue' | 'triage' | 'diagnose' | 'wayfinder';

export const PLANNING_BUTTONS: readonly PlanningButton[] = ['grill', 'grill-issue', 'triage', 'diagnose', 'wayfinder'];

export interface PlanningRequest {
  button: PlanningButton;
  repo: string;
  /** Triage: the issue to triage, or null for the whole queue. Every other action: its issue. */
  issue?: number | null;
  /** Grill: the wayfinder map the ticket belongs to. */
  map?: number | null;
}

export interface PlanningOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/**
 * The launch planner's Planning path: every Planning session runs the fixed Planning Route, so
 * there is nothing to route. It writes a pending launch for the session, then asks Orca for its
 * terminal: in the project's main worktree for Triage, in a fresh worktree for everything else.
 */
export function planAndLaunchPlanning(request: PlanningRequest, options: PlanningOptions): { launch: PendingSession } {
  const project = projectFor(request.repo, options);
  switch (request.button) {
    case 'triage':
      return launchTriage(request, project, options);
    case 'grill':
      return launchGrill(request, project, options);
    case 'grill-issue':
      return launchIssueSession(request, project, options, 'grill', (issue) => `/grill-with-docs ${issue}`);
    case 'diagnose':
      return launchIssueSession(request, project, options, 'diagnose', (issue) => `/diagnose-to-ticket ${issue}`);
    case 'wayfinder':
      return launchIssueSession(request, project, options, 'wayfinder', chartMapPrompt);
    default:
      throw new NotPlannable(`no Planning button ${String(request.button)}`);
  }
}

/** What one Planning session runs: its kind, the issue it is about (or null) and its skill command. */
interface SessionPlan {
  kind: PlanningKind;
  issue: number | null;
  prompt: string;
}

/** A Grill works one wayfinder ticket, in a fresh worktree linked to it, so it is keyed by the ticket. */
function launchGrill(request: PlanningRequest, project: Project, options: PlanningOptions): { launch: PendingSession } {
  const ticket = request.issue ?? null;
  const map = request.map ?? null;
  if (ticket === null || map === null) {
    throw new NotPlannable('a Grill needs both the wayfinder map and the ticket');
  }
  return launchInIssueWorktree({ kind: 'grill', issue: ticket, prompt: `/wayfinder ${map} ${ticket}` }, project, options);
}

/**
 * Send to wayfinder's prompt: chart a new map from the issue, turning the issue itself into the map.
 * A bare `/wayfinder N` would have the skill work through an existing map #N instead.
 */
function chartMapPrompt(issue: number): string {
  return (
    `/wayfinder Chart a new map from #${issue}, with #${issue} itself becoming the map: ` +
    `add the wayfinder:map label to #${issue}, remove needs-triage and any other triage label, ` +
    `and rewrite its body to the map template, keeping the original issue text under Notes. ` +
    `#${issue} is not an existing map to work through.`
  );
}

/**
 * Grill, Diagnose and Send to wayfinder each shape one issue in a fresh worktree linked to it;
 * they differ only in the prompt they build and the kind they record.
 */
function launchIssueSession(
  request: PlanningRequest,
  project: Project,
  options: PlanningOptions,
  kind: PlanningKind,
  promptFor: (issue: number) => string,
): { launch: PendingSession } {
  const issue = request.issue ?? null;
  if (issue === null) {
    throw new NotPlannable(`a ${kind} session needs the issue it is about`);
  }
  return launchInIssueWorktree({ kind, issue, prompt: promptFor(issue) }, project, options);
}

/** Starts the session in a fresh worktree named `<kind>-<issue>` and linked to the issue, keyed by the issue. */
function launchInIssueWorktree(
  plan: SessionPlan & { issue: number },
  project: Project,
  options: PlanningOptions,
): { launch: PendingSession } {
  const { issue } = plan;
  requireFirstCommit(project.repo, project.path, options.env, NotPlannable);
  return writeAndLaunch(pendingLaunchKey(project.repo, issue), `#${issue}`, plan, project, options, (launch) => [
    ...worktreeCreateArgs(project, `${plan.kind}-${issue}`),
    '--issue',
    String(issue),
    '--agent',
    orcaAgentFor(launch.route),
    '--surface',
    'terminal',
    '--prompt',
    plan.prompt,
  ]);
}

/**
 * A fresh worktree with no issue and no agent, named `<prefix>-<timestamp>`, for a session keyed by
 * its path. Answers with that path; `command` is what to start by hand if Orca doesn't say it.
 * `extra` is more `orca worktree create` flags: a Walkthrough's PR link, base and setup policy.
 */
export function createUnlinkedWorktree(
  project: Project,
  prefix: string,
  command: string,
  options: PlanningOptions,
  extra: readonly string[] = [],
): string {
  requireFirstCommit(project.repo, project.path, options.env, NotPlannable);
  const created = runCommand(
    orcaCommand(options.env),
    [...worktreeCreateArgs(project, `${prefix}-${timestamp(new Date())}`), ...extra, '--json'],
    { cwd: options.cwd, env: options.env, timeoutMs: 120_000 },
  );
  const root = record(parseJsonOutput(created.stdout, 'orca worktree create'));
  const path = stringOrNull(record(record(root['result'])['worktree'])['path']);
  if (path === null) {
    throw new CphError(`Orca created the worktree but did not say where; start ${command} in it by hand`);
  }
  return path;
}

/** A fresh, active worktree in the project, cut from its default branch rather than this one. */
function worktreeCreateArgs(project: Project, name: string): string[] {
  return ['worktree', 'create', '--repo', `id:${project.id}`, '--activate', '--no-parent', '--name', name];
}

/** `YYYYMMDD-HHMMSS` in UTC, which keeps the names of one issue's Retro worktrees, or one PR's Walkthrough worktrees, apart. */
function timestamp(now: Date): string {
  return now.toISOString().slice(0, 19).replaceAll('-', '').replaceAll(':', '').replace('T', '-');
}

/** Triage works on the issues themselves, so it runs in the main worktree and creates none. */
function launchTriage(request: PlanningRequest, project: Project, options: PlanningOptions): { launch: PendingSession } {
  if (project.path === null) {
    throw new NotPlannable(`Orca gave no main worktree for ${project.repo}`);
  }
  const issue = request.issue ?? null;
  const prompt = issue === null ? '/triage' : `/triage ${issue}`;
  return launchInWorktree({ kind: 'triage', issue, prompt }, project, project.path, options);
}

/** Opens an agent tab in an existing worktree, with the session's record keyed by the worktree's path. */
function launchInWorktree(
  plan: SessionPlan,
  project: Project,
  orcaPath: string,
  options: PlanningOptions,
): { launch: PendingSession } {
  const key = pendingWorktreeKey(canonical(localPath(orcaPath)));
  return writeAndLaunch(key, orcaPath, plan, project, options, (launch) => [
    'agent',
    'launch',
    '--agent',
    orcaAgentFor(launch.route),
    '--worktree',
    `path:${orcaPath}`,
    // The wrapper only routes a Harness started in a terminal, so never let it open as a chat.
    '--surface',
    'terminal',
    '--prompt',
    plan.prompt,
    '--focus',
  ]);
}

/**
 * Writes the session's record under `key`, then runs the Orca command that opens its terminal.
 * A second launch under the same key is refused while the first still waits for its tab, and a
 * failed Orca call takes the record back out, since nothing would ever pick it up.
 */
function writeAndLaunch(
  key: string,
  where: string,
  plan: SessionPlan,
  project: Project,
  options: PlanningOptions,
  orcaArgs: (launch: PendingSession) => string[],
): { launch: PendingSession } {
  const store = new EventStore({ env: options.env });
  if (plan.issue !== null) {
    refuseSecondPlan(store, project.repo, plan.issue);
  }
  if (readPendingLaunch(store, key) !== null) {
    throw new NotPlannable(`a launch is already waiting for its tab in ${where}`);
  }
  const launch = writePendingLaunch<PendingSession>(store, {
    key,
    kind: plan.kind,
    project: { repo: project.repo },
    issue: plan.issue,
    route: configFromEnv(options.env).planning,
    prompt: plan.prompt,
  });
  try {
    runCommand(orcaCommand(options.env), orcaArgs(launch), { cwd: options.cwd, env: options.env, timeoutMs: 120_000 });
  } catch (error) {
    deletePendingLaunch(store, key);
    throw error;
  }
  return { launch };
}

/**
 * At most one Planning session per issue (a Ticket or a Wayfinder ticket): while one is open, or
 * its launch still waits for its tab, a second Planning action for that issue is refused.
 */
function refuseSecondPlan(store: EventStore, repo: string, issue: number): void {
  const open = projectEvents(store.readEvents()).sessions.find(
    (session) => session.repo === repo && session.issue === issue && session.open,
  );
  if (open !== undefined) {
    throw new NotPlannable(`a ${open.kind ?? 'Planning'} session is already open for ${repo}#${issue}`);
  }
  for (const key of pendingKeys(store)) {
    const record = readPendingLaunch(store, key);
    if (record !== null && isPlanningRecord(record) && record.project.repo === repo && record.issue === issue) {
      throw new NotPlannable(`a ${record.kind} session for ${repo}#${issue} is already waiting for its tab`);
    }
  }
}

export function projectFor(repo: string, options: PlanningOptions): Project {
  const project = listProjects(options.env, options.cwd).find((candidate) => candidate.repo === repo);
  if (project === undefined) {
    throw new NotPlannable(`${repo} is not one of Orca's repos`);
  }
  return project;
}
