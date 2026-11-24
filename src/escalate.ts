import { findStarted } from './attempt.js';
import { configFromEnv, tierByName, type Config } from './config.js';
import { CphError } from './errors.js';
import { launchPreviewed, previewLaunch, type LaunchPreview, type LaunchRequest, type LaunchResult } from './launch.js';
import type { BuildKind } from './pending.js';
import type { EventStore, StoredEvent } from './store.js';

/**
 * Escalation: ending an Attempt the Route couldn't finish, so the next Attempt one rung up takes
 * the Ticket. Pure checks live in `planEscalation`; the rest runs in the order `prepareEscalation`
 * then `launchPrepared`, so a refusal or an unreadable issue is found before anything is written.
 */

export interface EscalationPlan {
  attempt: string;
  kind: BuildKind;
  repo: string;
  issue: number;
  fromTier: string;
  toTier: string;
}

export interface PreparedEscalation {
  plan: EscalationPlan;
  request: LaunchRequest;
  preview: LaunchPreview;
}

/**
 * Works out the rung the Attempt escalates to. `to` names a higher Tier; null means the next one
 * up. Throws a CphError for every refusal, and for an Attempt with no Tier to climb from.
 */
export function planEscalation(
  events: readonly StoredEvent[],
  config: Config,
  attempt: string,
  to: string | null,
): EscalationPlan {
  const started = findStarted(events, attempt);
  if (started === null) {
    throw new CphError(`no Attempt ${attempt} in the event log`);
  }

  const fromTier = started['tier'];
  if (typeof fromTier !== 'string') {
    throw new CphError(`Attempt ${attempt} ran an Off-Ladder Route, which has no Tier to escalate from`);
  }
  const fromIndex = config.ladder.findIndex((tier) => tier.name === fromTier);
  if (fromIndex === -1) {
    throw new CphError(`Attempt ${attempt} ran "${fromTier}", which is no longer on the Ladder`);
  }

  let target;
  if (to === null) {
    target = config.ladder[fromIndex + 1];
    if (target === undefined) {
      throw new CphError(`${fromTier} is the top Tier; there is no higher Tier to escalate to`);
    }
  } else {
    target = tierByName(config, to);
    if (config.ladder.indexOf(target) <= fromIndex) {
      throw new CphError(`--to must name a Tier above ${fromTier}, and ${target.name} is not`);
    }
  }

  const ticket = started['ticket'] as { repo: string; issue: number };
  return {
    attempt,
    kind: started['kind'] as BuildKind,
    repo: ticket.repo,
    issue: ticket.issue,
    fromTier,
    toTier: target.name,
  };
}

/** Why escalating the Attempt is refused, or null when it can go ahead (checked before any prompt). */
export function escalationRefusal(store: EventStore, env: NodeJS.ProcessEnv, attempt: string): string | null {
  try {
    planEscalation(store.readEvents(), configFromEnv(env), attempt, null);
    return null;
  } catch (error) {
    if (error instanceof CphError) {
      return error.message;
    }
    throw error;
  }
}

/**
 * Checks the escalation and reads the issue for the next Attempt, writing nothing. A caller
 * records the Attempt's end only after this returns.
 */
export function prepareEscalation(
  store: EventStore,
  options: { env: NodeJS.ProcessEnv; cwd: string },
  attempt: string,
  choice: { to: string | null; note: string | null },
): PreparedEscalation {
  const config = configFromEnv(options.env);
  const plan = planEscalation(store.readEvents(), config, attempt, choice.to);
  const request: LaunchRequest = {
    kind: plan.kind,
    repo: plan.repo,
    issue: plan.issue,
    escalation: { fromTier: plan.fromTier, toTier: plan.toTier },
    escalationNote: choice.note,
    prevAttempt: attempt,
  };
  const preview = previewLaunch(request, options, config);
  return { plan, request, preview };
}

/** Writes the next Attempt's pending launch and asks Orca for its worktree. */
export function launchPrepared(prepared: PreparedEscalation, options: { env: NodeJS.ProcessEnv; cwd: string }): LaunchResult {
  return launchPreviewed(prepared.request, prepared.preview, options);
}
