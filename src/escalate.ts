import { recordEnd, type EndVia } from './attempt.js';
import { configFromEnv, tierByName, type Config } from './config.js';
import { CphError, messageOf } from './errors.js';
import { planAndLaunch, type LaunchOptions, type LaunchRequest, type LaunchResult } from './launch.js';
import { DIAGNOSE_NOT_A_BUILD_KIND } from './pending.js';
import { project } from './projection.js';
import type { EventStore, StoredEvent } from './store.js';

/**
 * Escalation: ending an Attempt the Route couldn't finish, so the next Attempt one Tier up takes
 * the Ticket. `checkEscalation` decides without writing; `escalate` launches the next Attempt, and
 * only once that has worked does the caller record the escalated Attempt's end.
 */

/** A launch request for the Attempt after an escalated one. */
export type EscalationRequest = LaunchRequest & {
  escalation: { fromTier: string; toTier: string };
  prevAttempt: string;
};

/** Why the Attempt can't be escalated, or the request for the next Attempt when it can. */
export type EscalationCheck = { refused: string } | { request: EscalationRequest };

/**
 * Works out the Tier the Attempt escalates to. `to` names a higher Tier; null means the next one
 * up. Refuses an Off-Ladder Attempt, an old diagnose Attempt, the top Tier and a `to` that is not
 * higher.
 */
export function checkEscalation(
  events: readonly StoredEvent[],
  config: Config,
  attempt: string,
  to: string | null,
): EscalationCheck {
  const started = project(events).attempts.find((candidate) => candidate.id === attempt);
  if (started === undefined) {
    return { refused: `no Attempt ${attempt} in the event log` };
  }
  const { tier: fromTier, kind, repo, issue } = started;
  if (fromTier === null) {
    return { refused: `Attempt ${attempt} ran an Off-Ladder Route, which has no Tier to escalate from` };
  }
  if (kind === null || repo === null || issue === null) {
    return { refused: `Attempt ${attempt} has no kind or Ticket in the event log` };
  }
  if (kind === 'diagnose') {
    return { refused: `Attempt ${attempt} is a diagnose Attempt, and ${DIAGNOSE_NOT_A_BUILD_KIND}` };
  }
  const fromIndex = config.ladder.findIndex((tier) => tier.name === fromTier);
  if (fromIndex === -1) {
    return { refused: `Attempt ${attempt} ran "${fromTier}", which is no longer on the Ladder` };
  }

  let target;
  if (to === null) {
    target = config.ladder[fromIndex + 1];
    if (target === undefined) {
      return { refused: `${fromTier} is the top Tier; there is no higher Tier to escalate to` };
    }
  } else {
    target = tierByName(config, to);
    if (config.ladder.indexOf(target) <= fromIndex) {
      return { refused: `--to must name a Tier above ${fromTier}, and ${target.name} is not` };
    }
  }

  return {
    request: {
      kind,
      repo,
      issue,
      escalation: { fromTier, toTier: target.name },
      prevAttempt: attempt,
    },
  };
}

/** Where the page can escalate an Attempt: every Tier above it, the next rung first, or why it can't. */
export interface EscalationTargets {
  refused: string | null;
  tiers: string[];
}

export function escalationTargets(events: readonly StoredEvent[], config: Config, attempt: string): EscalationTargets {
  const check = checkEscalation(events, config, attempt, null);
  if ('refused' in check) {
    return { refused: check.refused, tiers: [] };
  }
  const fromIndex = config.ladder.findIndex((tier) => tier.name === check.request.escalation.fromTier);
  return { refused: null, tiers: config.ladder.slice(fromIndex + 1).map((tier) => tier.name) };
}

/** Why escalating the Attempt is refused, or null when it can go ahead (checked before any prompt). */
export function escalationRefusal(store: EventStore, env: NodeJS.ProcessEnv, attempt: string): string | null {
  const check = checkEscalation(store.readEvents(), configFromEnv(env), attempt, null);
  return 'refused' in check ? check.refused : null;
}

/**
 * Starts the Attempt after `attempt` on the next Tier up (or `to`), carrying the note. Writes
 * nothing for the escalated Attempt itself: a refusal or failed launch leaves it open, and the
 * caller records its end once this returns.
 */
export function escalate(
  store: EventStore,
  options: LaunchOptions,
  attempt: string,
  choice: { to: string | null; note: string | null },
): { request: EscalationRequest; result: LaunchResult } {
  const check = checkEscalation(store.readEvents(), configFromEnv(options.env), attempt, choice.to);
  if ('refused' in check) {
    throw new CphError(check.refused);
  }
  const request = { ...check.request, escalationNote: choice.note };
  try {
    return { request, result: planAndLaunch(request, options) };
  } catch (error) {
    throw new CphError(`could not start the next Attempt (${messageOf(error)}); ${attempt} is still open`, {
      cause: error,
    });
  }
}

/**
 * `escalate`, then the escalated Attempt's end, `via` the caller: the end is written only once
 * the next Attempt has started, so a refusal or failed launch leaves this one open.
 */
export function escalateAndEnd(
  store: EventStore,
  options: LaunchOptions,
  attempt: string,
  choice: { to: string | null; note: string | null },
  via: EndVia,
): { request: EscalationRequest; result: LaunchResult } {
  const escalated = escalate(store, options, attempt, choice);
  recordEnd(store, attempt, via, { reason: 'escalated', blame: null });
  return escalated;
}
