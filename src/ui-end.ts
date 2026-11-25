import {
  BLAMES,
  END_REASONS,
  findStarted,
  normalizeNote,
  recordEnd,
  type AnnotatedEvent,
  type Blame,
  type EndReason,
} from './attempt.js';
import { configFromEnv } from './config.js';
import { checkEscalation, escalate } from './escalate.js';
import { messageOf } from './errors.js';
import { listProjects } from './orca.js';
import { project } from './projection.js';
import { EventStore } from './store.js';
import { BadRequest } from './ui-launch.js';

interface Context {
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/** What the page sends to end an in-flight Attempt as done or abandoned. */
export interface PageEndRequest {
  attempt: string;
  reason: 'done' | 'abandoned';
  routeAgain?: boolean | null;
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
  const routeAgain = parseRouteAgain(value['routeAgain']);
  const blame = parseBlame(value['blame']);

  const store = new EventStore({ env: context.env });
  requireInFlight(store, attempt);
  recordEnd(store, attempt, 'page', { reason, routeAgain, blame });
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
  const ticketProject = listProjects(context.env, context.cwd).find((candidate) => candidate.repo === check.request.repo);
  if (ticketProject === undefined) {
    throw new BadRequest(`${check.request.repo} is not one of Orca's repos`);
  }

  const { request, result } = escalate(store, { ...context, orcaRepoId: ticketProject.id }, attempt, {
    to: to ?? null,
    note: normalizeNote(note),
  });
  recordEnd(store, attempt, 'page', { reason: 'escalated', routeAgain: null, blame: null });
  return { attempt, ...request.escalation, key: result.launch.key };
}

/** What the page's mark form sends: any of the fields, each a correction to the Attempt's end. */
export interface PageMarkRequest {
  attempt: string;
  endReason?: EndReason | null;
  routeAgain?: boolean | null;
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
  const routeAgain = parseRouteAgain(value['routeAgain']);
  if (routeAgain !== null) event.routeAgain = routeAgain;
  const blame = parseBlame(value['blame']);
  if (blame !== null) event.blame = blame;
  const note = value['note'];
  if (note != null && typeof note !== 'string') {
    throw new BadRequest('note must be text');
  }
  const trimmed = normalizeNote(note);
  if (trimmed !== null) event.note = trimmed;

  if (Object.keys(event).length === 2) {
    throw new BadRequest('nothing to record; give an end reason, route again, Blame or a note');
  }
  const store = new EventStore({ env: context.env });
  if (findStarted(store.readEvents(), attempt) === null) {
    throw new BadRequest(`no Attempt ${attempt} in the event log`);
  }
  store.append(event);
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

function objectBody(body: unknown, what: string): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequest(`${what} must be a JSON object`);
  }
  return body as Record<string, unknown>;
}

function parseAttempt(value: unknown): string {
  if (typeof value !== 'string' || value === '') {
    throw new BadRequest('attempt must name an Attempt');
  }
  return value;
}

function parseRouteAgain(value: unknown): boolean | null {
  if (value == null) return null;
  if (typeof value !== 'boolean') {
    throw new BadRequest('routeAgain must be true, false or null');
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
