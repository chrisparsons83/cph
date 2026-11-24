import { canonical } from './attempt.js';
import { configFromEnv } from './config.js';
import { CphError } from './errors.js';
import { runCommand } from './exec.js';
import { orcaAgentFor } from './launch.js';
import { parseJsonOutput, record, stringOrNull } from './json.js';
import { listProjects, localPath, orcaCommand, type Project } from './orca.js';
import {
  deletePendingLaunch,
  pendingLaunchKey,
  pendingWorktreeKey,
  readPendingLaunch,
  writePendingLaunch,
  type PendingSession,
  type PlanningKind,
} from './pending.js';
import { EventStore } from './store.js';

/** A Planning session the planner can't start as asked. */
export class NotPlannable extends CphError {}

/** The page's Planning buttons. */
export type PlanningButton = 'new-idea' | 'grill' | 'triage';

export const PLANNING_BUTTONS: readonly PlanningButton[] = ['new-idea', 'grill', 'triage'];

export interface PlanningRequest {
  button: PlanningButton;
  repo: string;
  /** Triage: the issue to triage, or null for the whole queue. Grill: the wayfinder ticket. */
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
 * terminal: in a fresh worktree for a Grill or a New idea, in the project's main worktree for Triage.
 */
export function planAndLaunchPlanning(request: PlanningRequest, options: PlanningOptions): { launch: PendingSession } {
  const project = projectFor(request.repo, options);
  switch (request.button) {
    case 'triage':
      return launchTriage(request, project, options);
    case 'grill':
      return launchGrill(request, project, options);
    case 'new-idea':
      return launchNewIdea(project, options);
    default:
      throw new NotPlannable(`no Planning button ${String(request.button)}`);
  }
}

/** A Grill works one wayfinder ticket, in a fresh worktree linked to it, so it is keyed by the ticket. */
function launchGrill(request: PlanningRequest, project: Project, options: PlanningOptions): { launch: PendingSession } {
  const ticket = request.issue ?? null;
  const map = request.map ?? null;
  if (ticket === null || map === null) {
    throw new NotPlannable('a Grill needs both the wayfinder map and the ticket');
  }
  const store = new EventStore({ env: options.env });
  const key = pendingLaunchKey(project.repo, ticket);
  const prompt = `/wayfinder ${map} ${ticket}`;
  const launch = writeSession(store, key, 'grill', project, ticket, prompt, options);
  try {
    runCommand(
      orcaCommand(options.env),
      [
        'worktree',
        'create',
        '--repo',
        `id:${project.id}`,
        '--activate',
        '--no-parent',
        '--name',
        `grill-${ticket}`,
        '--issue',
        String(ticket),
        '--agent',
        orcaAgentFor(launch.route),
        '--surface',
        'terminal',
        '--prompt',
        prompt,
      ],
      { cwd: options.cwd, env: options.env, timeoutMs: 120_000 },
    );
  } catch (error) {
    deletePendingLaunch(store, key);
    throw error;
  }
  return { launch };
}

/**
 * A New idea has no issue to key its record by, so the worktree is created first, bare, and
 * the session is keyed by its path before the agent is started in it.
 */
function launchNewIdea(project: Project, options: PlanningOptions): { launch: PendingSession } {
  const created = runCommand(
    orcaCommand(options.env),
    [
      'worktree',
      'create',
      '--repo',
      `id:${project.id}`,
      '--activate',
      '--no-parent',
      '--name',
      `new-idea-${timestamp(new Date())}`,
      '--json',
    ],
    { cwd: options.cwd, env: options.env, timeoutMs: 120_000 },
  );
  const root = record(parseJsonOutput(created.stdout, 'orca worktree create'));
  const path = stringOrNull(record(record(root['result'])['worktree'])['path']);
  if (path === null) {
    throw new CphError('Orca created the worktree but did not say where; start /grill-with-docs in it by hand');
  }
  return launchInWorktree('grill', project, null, '/grill-with-docs', path, options);
}

/** `YYYYMMDD-HHMMSS` in UTC, which keeps New idea worktree names apart. */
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
  return launchInWorktree('triage', project, issue, prompt, project.path, options);
}

/**
 * Writes the session's record keyed by the worktree's path, then opens an agent tab there. A
 * second session in the same worktree is refused while the first still waits for its tab.
 */
function launchInWorktree(
  kind: PlanningKind,
  project: Project,
  issue: number | null,
  prompt: string,
  orcaPath: string,
  options: PlanningOptions,
): { launch: PendingSession } {
  const store = new EventStore({ env: options.env });
  const key = pendingWorktreeKey(canonical(localPath(orcaPath)));
  if (readPendingLaunch(store, key) !== null) {
    throw new NotPlannable(`a launch is already waiting for its tab in ${orcaPath}`);
  }
  const launch = writeSession(store, key, kind, project, issue, prompt, options);
  try {
    runCommand(
      orcaCommand(options.env),
      [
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
        prompt,
        '--focus',
      ],
      { cwd: options.cwd, env: options.env, timeoutMs: 120_000 },
    );
  } catch (error) {
    // No tab means nothing will ever pick the record up, so don't strand it.
    deletePendingLaunch(store, key);
    throw error;
  }
  return { launch };
}

function writeSession(
  store: EventStore,
  key: string,
  kind: PlanningKind,
  project: Project,
  issue: number | null,
  prompt: string,
  options: PlanningOptions,
): PendingSession {
  return writePendingLaunch<PendingSession>(store, {
    key,
    kind,
    project: { repo: project.repo },
    issue,
    route: configFromEnv(options.env).planning,
    prompt,
  });
}

function projectFor(repo: string, options: PlanningOptions): Project {
  const project = listProjects(options.env, options.cwd).find((candidate) => candidate.repo === repo);
  if (project === undefined) {
    throw new NotPlannable(`${repo} is not one of Orca's repos`);
  }
  return project;
}
