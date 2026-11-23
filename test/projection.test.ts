import assert from 'node:assert/strict';
import { test } from 'node:test';

import { project } from '../src/projection.js';
import type { StoredEvent } from '../src/store.js';

let seq = 0;
function event(type: string, ts: string, body: Record<string, unknown>): StoredEvent {
  seq += 1;
  return { v: 1, id: `evt_${seq}`, ts, type, ...body };
}

const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };

function started(attempt: string, ts: string, patch: Record<string, unknown> = {}): StoredEvent {
  return event('attempt.started', ts, {
    attempt,
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    phase: 'build',
    route: SONNET,
    tier: 'sonnet-high',
    ladderVersion: 1,
    router: { size: 'M', verifiable: false, source: 'label', pick: { tier: 'sonnet-high', route: SONNET } },
    tags: [],
    prevAttempt: null,
    escalation: null,
    ...patch,
  });
}

function ended(attempt: string, ts: string, patch: Record<string, unknown> = {}): StoredEvent {
  return event('attempt.ended', ts, {
    attempt,
    via: 'menu',
    reason: 'done',
    routeAgain: true,
    blame: null,
    ...patch,
  });
}

test('annotations override the end menu field by field, the newest annotation winning', () => {
  const { attempts } = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z', { reason: 'done', routeAgain: true, blame: null }),
    event('attempt.annotated', '2026-11-20T11:00:00Z', { attempt: 'att_1', endReason: 'abandoned' }),
    event('attempt.annotated', '2026-11-20T12:00:00Z', { attempt: 'att_1', blame: 'spec', note: 'missing config format' }),
    event('attempt.annotated', '2026-11-20T13:00:00Z', { attempt: 'att_1', blame: 'environment' }),
  ]);

  const attempt = attempts[0];
  assert.equal(attempt?.endReason, 'abandoned');
  assert.equal(attempt?.routeAgain, true);
  assert.equal(attempt?.blame, 'environment');
  assert.equal(attempt?.note, 'missing config format');
});

test('an Off-Ladder Attempt has no Tier and is kept apart from Tier results', () => {
  const offLadderRoute = { ...SONNET, effort: 'low' };
  const { attempts } = project([
    started('att_tier', '2026-11-20T09:00:00Z'),
    started('att_off', '2026-11-20T09:30:00Z', {
      route: offLadderRoute,
      tier: null,
      tags: ['override', 'off-ladder'],
    }),
  ]);

  const [onLadder, offLadder] = attempts;
  assert.equal(onLadder?.tier, 'sonnet-high');
  assert.equal(onLadder?.offLadder, false);
  assert.equal(offLadder?.tier, null);
  assert.equal(offLadder?.offLadder, true);
  assert.equal(offLadder?.override, true);
  assert.deepEqual(offLadder?.route, offLadderRoute);
});

test('an Attempt not yet ended is open, with no end reason and nothing to mark', () => {
  const { attempts } = project([started('att_open', '2026-11-20T09:00:00Z')]);

  const attempt = attempts[0];
  assert.equal(attempt?.ended, null);
  assert.equal(attempt?.open, true);
  assert.equal(attempt?.endReason, null);
  assert.equal(attempt?.unmarked, false);
});

test('an Attempt ended by closing the tab is unmarked until an annotation gives its end reason', () => {
  const closed = [
    started('att_tab', '2026-11-20T09:00:00Z'),
    ended('att_tab', '2026-11-20T10:00:00Z', { via: 'sighup', reason: null, routeAgain: null, blame: null }),
  ];

  const before = project(closed).attempts[0];
  assert.equal(before?.open, false);
  assert.equal(before?.closedTab, true);
  assert.equal(before?.unmarked, true);

  const blameOnly = project([
    ...closed,
    event('attempt.annotated', '2026-11-20T11:00:00Z', { attempt: 'att_tab', blame: 'environment' }),
  ]).attempts[0];
  assert.equal(blameOnly?.unmarked, true);

  const marked = project([
    ...closed,
    event('attempt.annotated', '2026-11-20T11:00:00Z', { attempt: 'att_tab', endReason: 'done' }),
  ]).attempts[0];
  assert.equal(marked?.closedTab, true);
  assert.equal(marked?.unmarked, false);
  assert.equal(marked?.endReason, 'done');
});

test('the newest observed snapshot wins, even when an older one was logged later', () => {
  const { attempts } = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z'),
    event('attempt.observed', '2026-11-21T09:00:00Z', { attempt: 'att_1', followUpTurns: 3 }),
    event('attempt.observed', '2026-11-20T11:00:00Z', { attempt: 'att_1', followUpTurns: 1 }),
  ]);

  assert.equal(attempts[0]?.observed?.['followUpTurns'], 3);
});

test('an Attempt started by Escalation is linked to its Ticket and flagged as arriving by Escalation', () => {
  const opus = { ...SONNET, model: 'claude-opus-5-5', effort: 'medium' };
  const { attempts, tickets } = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z', { reason: 'escalated', via: 'cph escalate' }),
    started('att_2', '2026-11-20T10:01:00Z', {
      route: opus,
      tier: 'opus-medium',
      prevAttempt: 'att_1',
      escalation: { fromTier: 'sonnet-high', toTier: 'opus-medium' },
    }),
  ]);

  assert.deepEqual(
    attempts.map((attempt) => [attempt.id, attempt.tier, attempt.viaEscalation]),
    [
      ['att_1', 'sonnet-high', false],
      ['att_2', 'opus-medium', true],
    ],
  );
  assert.deepEqual(tickets, [{ key: 'acme/widgets#42', attemptIds: ['att_1', 'att_2'] }]);
});
