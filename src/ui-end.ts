import {
  BLAMES,
  END_REASONS,
  normalizeNote,
  recordAnnotation,
  recordEnd,
  type AnnotatedEvent,
  type Blame,
  type EndReason,
} from './attempt.js';
import { configFromEnv } from './config.js';
import { checkEscalation, escalateAndEnd } from './escalate.js';
import { CphError, messageOf } from './errors.js';
import { NotLaunchable } from './launch.js';
import { listProjects, type Project } from './orca.js';
import { project } from './projection.js';
import { EventStore } from './store.js';
import { BadRequest, objectBody, type Context } from './ui-launch.js';

/** The end reasons the page's end buttons give; escalating has its own action. */
export type PageEndReason = Exclude<EndReason, 'escalated'>;

/** What the page sends to end an in-flight Attempt as done or abandoned. */
export interface PageEndRequest {
  attempt: string;
  reason: PageEndReason;
  blame?: Blame | null;
}

export interface PageEndResult {
  attempt: string;
  reason: EndReason;
}

/** `POST /api/end`: ends an in-flight Attempt as done or abandoned, `via: page`. */
export function endFromPage(body: unknown, context: Context): PageEndResult {
  const value = objectBody(body, 'the end');
  const attempt = parseAttempt(value['attempt']);
  const reason = value['reason'];
  if (reason !== 'done' && reason !== 'abandoned') {
    throw new BadRequest('reason must be done or abandoned; escalate through /api/escalate');
  }
  const blame = parseBlame(value['blame']);

  const store = new EventStore({ env: context.env });
  requireInFlight(store, attempt);
  recordEnd(store, attempt, 'page', { reason, blame });
  return { attempt, reason };
}

/** What the page sends to escalate an in-flight Attempt: the next rung, or a chosen higher Tier. */
export interface PageEscalateRequest {
  attempt: string;
  to?: string | null;
  note?: string | null;
}

export interface PageEscalateResult {
  attempt: string;
  fromTier: string;
  toTier: string;
  /** The pending-launch key of the next Attempt. */
  key: string;
}

/**
 * `POST /api/escalate`: the same path as `cph escalate`. The next Attempt is started in the
 * project's Orca repo first; only once that has worked is this one ended as escalated, `via: page`.
 * A refusal, such as at the top Tier, is a 400 and writes nothing.
 */
export function escalateFromPage(body: unknown, context: Context): PageEscalateResult {
  const value = objectBody(body, 'the escalation');
  const attempt = parseAttempt(value['attempt']);
  const to = value['to'];
  if (to != null && typeof to !== 'string') {
    throw new BadRequest('to must be a Tier name');
  }
  const note = value['note'];
  if (note != null && typeof note !== 'string') {
    throw new BadRequest('note must be text');
  }

  const store = new EventStore({ env: context.env });
  requireInFlight(store, attempt);
  let check;
  try {
    check = checkEscalation(store.readEvents(), configFromEnv(context.env), attempt, to ?? null);
  } catch (error) {
    // An unknown Tier name.
    throw new BadRequest(messageOf(error));
  }
  if ('refused' in check) {
    throw new BadRequest(check.refused);
  }
  let project: Project | undefined;
  try {
    const { request, result } = escalateAndEnd(
      store,
      {
        ...context,
        get orcaProject(): Pick<Project, 'id' | 'path'> {
          if (project === undefined) {
            const found = listProjects(context.env, context.cwd).find((candidate) => candidate.repo === check.request.repo);
            if (found === undefined) {
              throw new BadRequest(`${check.request.repo} is not one of Orca's repos`);
            }
            project = found;
          }
          return project;
        },
      },
      attempt,
      { to: to ?? null, note: normalizeNote(note) },
      'page',
    );
    return { attempt, ...request.escalation, key: result.launch.key };
  } catch (error) {
    if (error instanceof CphError && (error.cause instanceof NotLaunchable || error.cause instanceof BadRequest)) {
      throw new BadRequest(error.message);
    }
    throw error;
  }
}

/** What the page's mark form sends: any of the fields, each a correction to the Attempt's end. */
export interface PageMarkRequest {
  attempt: string;
  endReason?: EndReason | null;
  blame?: Blame | null;
  note?: string | null;
}

export interface PageMarkResult {
  attempt: string;
}

/**
 * `POST /api/mark`: the page's `cph mark`. Appends `attempt.annotated` with only the fields
 * given (a blank note is no note); earlier lines are never touched.
 */
export function markFromPage(body: unknown, context: Context): PageMarkResult {
  const value = objectBody(body, 'the mark');
  const attempt = parseAttempt(value['attempt']);
  const event: AnnotatedEvent = { type: 'attempt.annotated', attempt };

  const endReason = value['endReason'];
  if (endReason != null) {
    if (typeof endReason !== 'string' || !(END_REASONS as readonly string[]).includes(endReason)) {
      throw new BadRequest(`endReason must be ${END_REASONS.join(', ')} or null`);
    }
    event.endReason = endReason as EndReason;
  }
  const blame = parseBlame(value['blame']);
  if (blame !== null) event.blame = blame;
  const note = value['note'];
  if (note != null && typeof note !== 'string') {
    throw new BadRequest('note must be text');
  }
  const trimmed = normalizeNote(note);
  if (trimmed !== null) event.note = trimmed;

  try {
    recordAnnotation(new EventStore({ env: context.env }), event);
  } catch (error) {
    throw error instanceof CphError ? new BadRequest(error.message) : error;
  }
  return { attempt };
}

/** The Attempt must have started and not yet ended; a correction goes through the mark form. */
function requireInFlight(store: EventStore, attempt: string): void {
  const found = project(store.readEvents()).attempts.find((candidate) => candidate.id === attempt);
  if (found === undefined) {
    throw new BadRequest(`no Attempt ${attempt} in the event log`);
  }
  if (!found.open) {
    throw new BadRequest(`Attempt ${attempt} already ended; correct it with the mark form`);
  }
}

function parseAttempt(value: unknown): string {
  if (typeof value !== 'string' || value === '') {
    throw new BadRequest('attempt must name an Attempt');
  }
  return value;
}

function parseBlame(value: unknown): Blame | null {
  if (value == null) return null;
  if (typeof value !== 'string' || !(BLAMES as readonly string[]).includes(value)) {
    throw new BadRequest(`blame must be ${BLAMES.join(', ')} or null`);
  }
  return value as Blame;
}
