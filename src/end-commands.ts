import { parseArgs } from 'node:util';

import {
  BLAMES,
  END_REASONS,
  findEnd,
  findStarted,
  latestAttemptIn,
  recordEnd,
  type AnnotatedEvent,
  type Blame,
  type EndReason,
  type EndVia,
} from './attempt.js';
import { escalate } from './escalate.js';
import { CphError } from './errors.js';
import { tryRunCommand } from './exec.js';
import { EventStore } from './store.js';

export interface CommandContext {
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

/** `cph done`: ends the current worktree's Attempt as done. */
export function runDone(args: string[], context: CommandContext): number {
  parseArgs({ args, options: {}, strict: true });
  return endFromShell(context, 'done', 'cph done', null);
}

/** `cph abandon [--blame route|spec|environment]`: ends the current worktree's Attempt as abandoned. */
export function runAbandon(args: string[], context: CommandContext): number {
  const { values } = parseArgs({ args, options: { blame: { type: 'string' } }, strict: true });
  const blame = values.blame === undefined ? null : parseChoice(values.blame, BLAMES, 'Blame');
  return endFromShell(context, 'abandoned', 'cph abandon', blame);
}

/**
 * `cph escalate [--to <tier>] [--note <text>]`: starts the next Attempt one Tier up (or on the
 * named higher Tier) with the same kind, then ends the current worktree's Attempt as escalated.
 * A refusal or a failed launch leaves the Attempt open, so the command can simply be run again.
 */
export function runEscalate(args: string[], context: CommandContext): number {
  const { values } = parseArgs({
    args,
    strict: true,
    options: { to: { type: 'string' }, note: { type: 'string' } },
  });

  const store = new EventStore({ env: context.env });
  const attempt = currentAttempt(store, context);
  const { request, result } = escalate(store, context, attempt, {
    to: values.to ?? null,
    note: values.note ?? null,
  });

  recordEnd(store, attempt, 'cph escalate', { reason: 'escalated', routeAgain: null, blame: null });
  context.stdout.write(`${attempt}: escalated to ${request.escalation.toTier} - ${result.launch.key}\n`);
  return 0;
}

function endFromShell(context: CommandContext, reason: EndReason, via: EndVia, blame: Blame | null): number {
  const store = new EventStore({ env: context.env });
  const attempt = currentAttempt(store, context);

  recordEnd(store, attempt, via, { reason, routeAgain: null, blame });
  context.stdout.write(`${attempt}: ${reason}\n`);
  return 0;
}

/** The Attempt the shell is in, which must not have ended yet. */
function currentAttempt(store: EventStore, context: CommandContext): string {
  const events = store.readEvents();
  const worktree = worktreeRoot(context);
  const attempt = latestAttemptIn(events, worktree);

  if (attempt === null) {
    throw new CphError(`no Attempt was started in ${worktree}`);
  }
  const ended = findEnd(events, attempt);
  if (ended !== null) {
    const how = typeof ended['reason'] === 'string' ? ended['reason'] : `via ${String(ended['via'])}`;
    throw new CphError(
      `Attempt ${attempt} already ended (${how}); correct it with \`cph mark ${attempt}\``,
    );
  }
  return attempt;
}

/**
 * `cph mark <id> [--reason …] [--route-again yes|no] [--blame …] [--note …]`: appends an
 * `attempt.annotated` correction. Fields left out are null; earlier lines are never touched.
 */
export function runMark(args: string[], context: CommandContext): number {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      reason: { type: 'string' },
      'route-again': { type: 'string' },
      blame: { type: 'string' },
      note: { type: 'string' },
    },
  });

  const [attempt, ...extra] = positionals;
  if (attempt === undefined || extra.length > 0) {
    throw new CphError('usage: cph mark <attempt id> [--reason …] [--route-again yes|no] [--blame …] [--note …]');
  }

  const event: AnnotatedEvent = { type: 'attempt.annotated', attempt };
  if (values.reason !== undefined) {
    event.endReason = parseChoice(values.reason, END_REASONS, 'the end reason');
  }
  if (values['route-again'] !== undefined) {
    event.routeAgain = parseChoice(values['route-again'], YES_NO, '--route-again') === 'yes';
  }
  if (values.blame !== undefined) {
    event.blame = parseChoice(values.blame, BLAMES, 'Blame');
  }
  if (values.note !== undefined) {
    event.note = values.note;
  }
  if (Object.keys(event).length === 2) {
    throw new CphError('nothing to record; give --reason, --route-again, --blame or --note');
  }

  const store = new EventStore({ env: context.env });
  if (findStarted(store.readEvents(), attempt) === null) {
    throw new CphError(`no Attempt ${attempt} in the event log`);
  }
  store.append(event);
  context.stdout.write(`${attempt}: marked\n`);
  return 0;
}

const YES_NO = ['yes', 'no'] as const;

/** Checks a flag value against its allowed choices, naming them all when it doesn't match. */
function parseChoice<T extends string>(value: string, choices: readonly T[], label: string): T {
  if ((choices as readonly string[]).includes(value)) {
    return value as T;
  }
  const listed = `${choices.slice(0, -1).join(', ')} or ${String(choices.at(-1))}`;
  throw new CphError(`${label} must be ${listed}, not "${value}"`);
}

/** The worktree the shell is in: its git top level, or the directory itself outside git. */
function worktreeRoot(context: CommandContext): string {
  const topLevel = tryRunCommand('git', ['rev-parse', '--show-toplevel'], {
    cwd: context.cwd,
    env: context.env,
  });
  return topLevel?.stdout.trim() || context.cwd;
}
