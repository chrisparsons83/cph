import type { RouteChoice } from './config.js';
import { NotPlannable } from './planning.js';
import { openDisagreement, project, type Grade, type ProjectedAttempt } from './projection.js';
import { NotRetroable, planAndLaunchRetro, requireRetroCandidate } from './retro.js';
import { EventStore } from './store.js';
import { BadRequest, objectBody, type Context } from './ui-launch.js';

/** Which side of a Grader disagreement I call right. */
export type RulingSide = 'v1' | 'grader';

/** My Grade ruling on one verdict. It is evidence about Grade v1 and never changes the Grade. */
export interface GradeRuledEvent {
  type: 'grade.ruled';
  attempt: string;
  right: RulingSide;
  /** The verdict judged, by its grader run and prompt version. */
  run: string;
  promptVersion: number;
  /** The two Grades as they stood when I ruled. */
  grade: Grade;
  graderGrade: Grade;
}

/** What the page's two ruling buttons send. `run` names the verdict the page was showing. */
export interface PageRulingRequest {
  attempt: string;
  run: string;
  right: RulingSide;
}

export interface PageRulingResult {
  attempt: string;
  right: RulingSide;
}

/** `POST /api/ruling`: records a Grade ruling on the disagreement the page showed. */
export function ruleFromPage(body: unknown, context: Context): PageRulingResult {
  const value = objectBody(body, 'the ruling');
  const right = value['right'];
  if (right !== 'v1' && right !== 'grader') {
    throw new BadRequest('right must be v1 or grader');
  }
  const store = new EventStore({ env: context.env });
  const attempt = findAttempt(store, value['attempt']);
  const disagreement = openDisagreement(attempt);
  if (disagreement === null || disagreement.run !== value['run']) {
    throw new BadRequest(`Attempt ${attempt.id} has no open disagreement on that verdict; reload the page`);
  }
  const event: GradeRuledEvent = {
    type: 'grade.ruled',
    attempt: attempt.id,
    right,
    run: disagreement.run,
    promptVersion: disagreement.promptVersion,
    grade: disagreement.grade,
    graderGrade: disagreement.graderGrade,
  };
  store.append(event);
  return { attempt: attempt.id, right };
}

/** My Skip of a Retro candidate: no reason asked, and the line never comes back. */
export interface RetroSkippedEvent {
  type: 'retro.skipped';
  attempt: string;
}

export interface PageSkipRequest {
  attempt: string;
}

/** What the page gets back once a Retro candidate is skipped. */
export interface PageSkipResult {
  attempt: string;
}

/** `POST /api/retro/skip`: clears a Retro candidate without a Retro session. */
export function skipRetroFromPage(body: unknown, context: Context): PageSkipResult {
  const value = objectBody(body, 'the skip');
  const store = new EventStore({ env: context.env });
  const attempt = findAttempt(store, value['attempt']);
  asBadRequest(() => requireRetroCandidate(attempt));
  const event: RetroSkippedEvent = { type: 'retro.skipped', attempt: attempt.id };
  store.append(event);
  return { attempt: attempt.id };
}

/** What the page sends to start a Retro session for a Retro candidate. */
export interface PageRetroRequest {
  attempt: string;
}

/** What the page gets back once the Retro session's terminal has been asked for. */
export interface PageRetroResult {
  attempt: string;
  route: RouteChoice;
  prompt: string;
}

/** `POST /api/retro`: starts a Retro session through the launch planner's Retro path. */
export function retroFromPage(body: unknown, context: Context): PageRetroResult {
  const attempt = objectBody(body, 'the retro')['attempt'];
  if (typeof attempt !== 'string' || attempt === '') {
    throw new BadRequest('attempt must name an Attempt');
  }
  const { launch } = asBadRequest(() => planAndLaunchRetro(attempt, context));
  return { attempt: launch.attempt, route: launch.route, prompt: launch.prompt };
}

/** Runs a Retro action, answering the page's own mistakes as a bad request. */
function asBadRequest<T>(action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof NotRetroable || error instanceof NotPlannable) {
      throw new BadRequest(error.message);
    }
    throw error;
  }
}

function findAttempt(store: EventStore, id: unknown): ProjectedAttempt {
  const found = project(store.readEvents()).attempts.find((candidate) => candidate.id === id);
  if (found === undefined) {
    throw new BadRequest(`no Attempt ${String(id)} in the event log`);
  }
  return found;
}
