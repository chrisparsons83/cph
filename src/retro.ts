import { canonical } from './attempt.js';
import { sweep } from './collector.js';
import { configFromEnv } from './config.js';
import { CphError } from './errors.js';
import { runCommand } from './exec.js';
import { agentLaunchArgs } from './launch.js';
import { localPath, orcaCommand } from './orca.js';
import {
  deletePendingLaunch,
  isRetroRecord,
  pendingKeys,
  pendingWorktreeKey,
  readPendingLaunch,
  writePendingLaunch,
  type PendingRetro,
} from './pending.js';
import { createUnlinkedWorktree, projectFor, type PlanningOptions } from './planning.js';
import { openRetroCandidate, project, transcriptsOf, type OpenRetroCandidate, type ProjectedAttempt, type SnapshotTranscript } from './projection.js';
import { EventStore } from './store.js';

/** A Retro session asked for on an Attempt that doesn't exist or isn't waiting for one. */
export class NotRetroable extends CphError {}

/**
 * How long a launched Retro session holds off a second one while it waits for its tab. A tab opens
 * in seconds, so an older record is one that nothing is going to pick up.
 */
const WAITING_RETRO_MS = 5 * 60 * 1000;

/** Why the Attempt is a Retro candidate, refusing one that isn't waiting for a retro. */
export function requireRetroCandidate(attempt: ProjectedAttempt): OpenRetroCandidate {
  const retro = openRetroCandidate(attempt);
  if (retro === null) {
    throw new NotRetroable(`Attempt ${attempt.id} is not waiting for a retro; reload the page`);
  }
  return retro;
}

/**
 * The launch planner's Retro path: collects the Attempt's Project, so the prompt names every
 * transcript, then writes a pending launch and starts `/retro` on the fixed Planning Route, in a
 * fresh worktree cut from the Project's default branch, so repo changes get their own branch.
 */
export function planAndLaunchRetro(attemptId: string, options: PlanningOptions): { launch: PendingRetro } {
  const store = new EventStore({ env: options.env });
  const find = (): ProjectedAttempt | undefined =>
    project(store.readEvents()).attempts.find((candidate) => candidate.id === attemptId);
  const repo = find()?.repo;
  if (repo != null) {
    sweep(store, options.env, { repo });
  }
  const attempt = find();
  if (attempt === undefined) {
    throw new NotRetroable(`no Attempt ${attemptId}`);
  }
  const retro = requireRetroCandidate(attempt);
  const { issue } = attempt;
  if (repo == null || issue === null) {
    throw new NotRetroable(`Attempt ${attempt.id} names no Ticket`);
  }
  clearWaitingRetro(store, attempt.id);

  const orcaProject = projectFor(repo, options);
  const prompt = retroPrompt(attempt, retro);
  const path = createUnlinkedWorktree(orcaProject, `retro-${issue}`, '/retro', options);
  const launch = writePendingLaunch<PendingRetro>(store, {
    key: pendingWorktreeKey(canonical(localPath(path))),
    kind: 'retro',
    attempt: attempt.id,
    project: { repo },
    issue,
    route: configFromEnv(options.env).planning,
    prompt,
  });
  try {
    runCommand(orcaCommand(options.env), agentLaunchArgs(launch.route, path, prompt), {
      cwd: options.cwd,
      env: options.env,
      timeoutMs: 120_000,
    });
  } catch (error) {
    // No tab means nothing will ever pick the record up, so don't strand it.
    deletePendingLaunch(store, launch.key);
    throw error;
  }
  return { launch };
}

/**
 * Until the wrapper starts it, a launched Retro session is only its pending record. A fresh one
 * refuses a second launch; a stale one is taken out, so Start retro can't stay stuck behind it.
 */
function clearWaitingRetro(store: EventStore, attempt: string): void {
  for (const key of pendingKeys(store)) {
    const record = readPendingLaunch(store, key);
    if (record === null || !isRetroRecord(record) || record.attempt !== attempt) {
      continue;
    }
    if (Date.now() - Date.parse(record.ts) < WAITING_RETRO_MS) {
      throw new NotRetroable(`a Retro session for ${attempt} is already waiting for its tab (${record.key})`);
    }
    deletePendingLaunch(store, key);
  }
}

/** The `/retro` command with everything the skill needs to review this Attempt from a fresh session. */
function retroPrompt(attempt: ProjectedAttempt, retro: OpenRetroCandidate): string {
  const why = [`Why: environment Blame (${retro.inferred ? 'inferred' : 'mine'}).`];
  if (retro.graderReason !== null) why.push(`Grader: "${retro.graderReason}".`);
  if (attempt.note !== null) why.push(`My Blame note: "${attempt.note.replace(/\s+/g, ' ')}"`);
  const lines = [
    `/retro ${attempt.ticket}, Attempt ${attempt.id}`,
    why.join(' '),
    `Attempt transcripts: ${pathList(transcriptsOf(attempt))}`,
  ];
  if (attempt.review !== null) {
    lines.push(`Review transcripts: ${pathList(transcriptsOf(attempt.review))}`);
  }
  return lines.join('\n');
}

function pathList(transcripts: readonly SnapshotTranscript[]): string {
  const paths = transcripts.map(({ path }) => (path.includes(' ') ? `"${path}"` : path));
  return paths.length === 0 ? 'none collected' : paths.join(' ');
}
