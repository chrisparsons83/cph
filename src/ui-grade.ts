import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { messageOf } from './errors.js';
import { awaitsGrading, project } from './projection.js';
import { EventStore } from './store.js';
import { BadRequest, objectBody, type Context } from './ui-launch.js';

/** What Grade all (no `attempt`) or one Attempt's Grade button sends. */
export interface PageGradeRequest {
  attempt?: string | null;
}

/** The page's grading run: what is being graded now, and why the last run failed. */
export interface GradingStatus {
  /** `attempt` is null for a run over every Attempt; `attempts` is how many it set out to grade. */
  running: { attempt: string | null; attempts: number } | null;
  /** The last run's complaint, with the Attempt it was over (null for Grade all). */
  failed: { attempt: string | null; message: string } | null;
}

/** One status for the process, so every address `cph ui` listens on sees the same run. */
let status: GradingStatus = { running: null, failed: null };

/** `GET /api/grading` */
export function gradingStatus(): GradingStatus {
  return status;
}

/**
 * `POST /api/grade`: runs `cph grade`, over one Attempt when it names one, and answers at once. It
 * runs as its own process, since grading takes minutes and the page must stay answering.
 */
export function gradeFromPage(body: unknown, context: Context): GradingStatus {
  const attempt = objectBody(body, 'the grading')['attempt'] ?? null;
  if (attempt !== null && typeof attempt !== 'string') {
    throw new BadRequest('attempt must name an Attempt');
  }
  if (status.running !== null) {
    throw new BadRequest('a grading run is already going; wait for it to finish');
  }
  const waiting = project(new EventStore({ env: context.env }).readEvents()).attempts.filter(
    (candidate) => awaitsGrading(candidate) && (attempt === null || candidate.id === attempt),
  );
  if (waiting.length === 0) {
    throw new BadRequest('nothing to grade; reload the page');
  }
  status = { running: { attempt, attempts: waiting.length }, failed: null };
  runCphGrade(attempt, context);
  return status;
}

/** The CLI beside this module: built, or the source `cph ui --dev` runs under the same loader. */
const CLI = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './cli.ts' : './cli.js', import.meta.url));

function runCphGrade(attempt: string | null, context: Context): void {
  let stderr = '';
  const end = (message: string | null): void => {
    status = { running: null, failed: message === null ? null : { attempt, message } };
  };
  const args = attempt === null ? [] : [attempt];
  const child = spawn(process.execPath, [...process.execArgv, CLI, 'grade', ...args], {
    cwd: context.cwd,
    env: context.env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.once('error', (error) => end(`cannot run cph grade: ${messageOf(error)}`));
  child.once('close', (code) => end(code === 0 ? null : stderr.trim() || `cph grade failed (exit ${String(code)})`));
}
