import assert from 'node:assert/strict';
import { test } from 'node:test';

import { needsGrading, project } from '../src/projection.js';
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
    blame: null,
    ...patch,
  });
}

test('annotations override the end menu field by field, the newest annotation winning', () => {
  const { attempts } = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z', { reason: 'done', blame: null }),
    event('attempt.annotated', '2026-11-20T11:00:00Z', { attempt: 'att_1', endReason: 'abandoned' }),
    event('attempt.annotated', '2026-11-20T12:00:00Z', { attempt: 'att_1', blame: 'spec', note: 'missing config format' }),
    event('attempt.annotated', '2026-11-20T13:00:00Z', { attempt: 'att_1', blame: 'environment' }),
  ]);

  const attempt = attempts[0];
  assert.equal(attempt?.endReason, 'abandoned');
  assert.equal(attempt?.blame, 'environment');
  assert.equal(attempt?.note, 'missing config format');
});

test('route again on old end and annotation events is ignored', () => {
  const { attempts } = project([
    started('att_old', '2026-11-20T09:00:00Z'),
    ended('att_old', '2026-11-20T10:00:00Z', { reason: 'abandoned', routeAgain: true, blame: 'spec' }),
    event('attempt.annotated', '2026-11-20T11:00:00Z', { attempt: 'att_old', routeAgain: false }),
  ]);

  const attempt = attempts[0];
  assert.equal(attempt?.endReason, 'abandoned');
  assert.equal(attempt?.blame, 'spec');
  assert.ok(!('routeAgain' in (attempt ?? {})));
  assert.ok(!('routeAgain' in (attempt?.annotations ?? {})));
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
    ended('att_tab', '2026-11-20T10:00:00Z', { via: 'sighup', reason: null, blame: null }),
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
  assert.deepEqual(tickets.map((ticket) => [ticket.key, ticket.attemptIds]), [['acme/widgets#42', ['att_1', 'att_2']]]);
});

function observedEvent(attempt: string, ts: string, patch: Record<string, unknown> = {}): StoredEvent {
  return event('attempt.observed', ts, { attempt, humanTurns: 1, commandTurns: 0, followUpTurns: 0, ...patch });
}

test('Grade v1: failed if escalated or abandoned, assisted past 2 Follow-up turns, clean otherwise', () => {
  const { attempts } = project([
    started('att_clean', '2026-11-20T09:00:00Z'),
    ended('att_clean', '2026-11-20T10:00:00Z'),
    observedEvent('att_clean', '2026-11-20T10:01:00Z', { followUpTurns: 2 }),

    started('att_assisted', '2026-11-20T09:00:00Z'),
    ended('att_assisted', '2026-11-20T10:00:00Z'),
    observedEvent('att_assisted', '2026-11-20T10:01:00Z', { followUpTurns: 3 }),

    started('att_escalated', '2026-11-20T09:00:00Z'),
    ended('att_escalated', '2026-11-20T10:00:00Z', { reason: 'escalated' }),
    observedEvent('att_escalated', '2026-11-20T10:01:00Z'),

    started('att_marked', '2026-11-20T09:00:00Z'),
    ended('att_marked', '2026-11-20T10:00:00Z', { reason: null, via: 'sighup' }),
    event('attempt.annotated', '2026-11-20T11:00:00Z', { attempt: 'att_marked', endReason: 'abandoned' }),

    started('att_open', '2026-11-20T09:00:00Z'),
    observedEvent('att_open', '2026-11-20T10:01:00Z'),

    started('att_unmarked', '2026-11-20T09:00:00Z'),
    ended('att_unmarked', '2026-11-20T10:00:00Z', { reason: null, via: 'sighup' }),
    observedEvent('att_unmarked', '2026-11-20T10:01:00Z'),

    started('att_unobserved', '2026-11-20T09:00:00Z'),
    ended('att_unobserved', '2026-11-20T10:00:00Z'),
  ]);

  assert.deepEqual(
    attempts.map((attempt) => [attempt.id, attempt.grade]),
    [
      ['att_clean', 'clean'],
      ['att_assisted', 'assisted'],
      ['att_escalated', 'failed'],
      ['att_marked', 'failed'],
      ['att_open', null],
      ['att_unmarked', null],
      ['att_unobserved', null],
    ],
  );
});

test('the newest snapshot decides the Grade', () => {
  const { attempts } = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z'),
    observedEvent('att_1', '2026-11-20T12:00:00Z', { followUpTurns: 0 }),
    observedEvent('att_1', '2026-11-20T11:00:00Z', { followUpTurns: 5 }),
  ]);
  assert.equal(attempts[0]?.grade, 'clean');
});

test('Settled: escalated or abandoned, or done with a merged or closed PR; never while open', () => {
  const { attempts } = project([
    started('att_abandoned', '2026-11-20T09:00:00Z'),
    ended('att_abandoned', '2026-11-20T10:00:00Z', { reason: 'abandoned' }),
    started('att_done', '2026-11-20T09:00:00Z'),
    ended('att_done', '2026-11-20T10:00:00Z'),
    started('att_merged', '2026-11-20T09:00:00Z'),
    ended('att_merged', '2026-11-20T10:00:00Z'),
    observedEvent('att_merged', '2026-11-20T11:00:00Z', { pr: { number: 7, state: 'merged' } }),
    started('att_closed', '2026-11-20T09:00:00Z'),
    ended('att_closed', '2026-11-20T10:00:00Z'),
    observedEvent('att_closed', '2026-11-20T11:00:00Z', { pr: { number: 8, state: 'closed' } }),
    started('att_pr_open', '2026-11-20T09:00:00Z'),
    ended('att_pr_open', '2026-11-20T10:00:00Z'),
    observedEvent('att_pr_open', '2026-11-20T11:00:00Z', { pr: { number: 9, state: 'open' } }),
    started('att_open', '2026-11-20T09:00:00Z'),
    event('attempt.annotated', '2026-11-20T11:00:00Z', { attempt: 'att_open', note: 'still going' }),
  ]);
  assert.deepEqual(
    attempts.map((attempt) => [attempt.id, attempt.settled]),
    [
      ['att_abandoned', true],
      ['att_done', false],
      ['att_merged', true],
      ['att_closed', true],
      ['att_pr_open', false],
      ['att_open', false],
    ],
  );
});

test('marking an Attempt that never ended with an end reason ends it, so it can be graded and Settled', () => {
  const { attempts } = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    event('attempt.annotated', '2026-11-24T09:00:00Z', { attempt: 'att_1', endReason: 'abandoned' }),
  ]);
  const attempt = attempts[0];
  assert.equal(attempt?.open, false);
  assert.equal(attempt?.unmarked, false);
  assert.equal(attempt?.grade, 'failed');
  assert.equal(attempt?.settled, true);
});

test('a done Attempt whose snapshot found no transcript is not graded', () => {
  const { attempts } = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z'),
    observedEvent('att_1', '2026-11-20T10:01:00Z', { transcripts: [], humanTurns: 0 }),
  ]);
  assert.equal(attempts[0]?.grade, null);
});

test('Grade v1 counts a Hand commit as assistance', () => {
  const { attempts } = project([
    started('att_hand', '2026-11-20T09:00:00Z'),
    ended('att_hand', '2026-11-20T10:00:00Z'),
    observedEvent('att_hand', '2026-11-20T10:01:00Z', {
      followUpTurns: 0,
      commits: { harness: ['a'.repeat(40)], hand: ['b'.repeat(40)], uncertain: false },
    }),

    started('att_harness_only', '2026-11-20T09:00:00Z'),
    ended('att_harness_only', '2026-11-20T10:00:00Z'),
    observedEvent('att_harness_only', '2026-11-20T10:01:00Z', {
      followUpTurns: 0,
      commits: { harness: ['c'.repeat(40)], hand: [], uncertain: false },
    }),
  ]);

  assert.deepEqual(
    attempts.map((attempt) => [attempt.id, attempt.grade]),
    [
      ['att_hand', 'assisted'],
      ['att_harness_only', 'clean'],
    ],
  );
});

test('an Attempt whose commit split is uncertain is not graded rather than guessed', () => {
  const { attempts } = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z'),
    observedEvent('att_1', '2026-11-20T10:01:00Z', {
      followUpTurns: 0,
      commits: { harness: ['a'.repeat(40)], hand: [], uncertain: true },
    }),
  ]);

  assert.equal(attempts[0]?.commitsUncertain, true);
  assert.equal(attempts[0]?.grade, null);
});

test('a Review links to its Attempt, and only a done, unsettled Attempt with no Review is reviewable', () => {
  const { attempts, reviews } = project([
    started('att_done', '2026-11-20T09:00:00Z'),
    ended('att_done', '2026-11-20T10:00:00Z'),
    started('att_marked', '2026-11-20T09:00:00Z'),
    ended('att_marked', '2026-11-20T10:00:00Z', { reason: null, via: 'sighup' }),
    event('attempt.annotated', '2026-11-20T11:00:00Z', { attempt: 'att_marked', endReason: 'done' }),
    started('att_merged', '2026-11-20T09:00:00Z'),
    ended('att_merged', '2026-11-20T10:00:00Z'),
    observedEvent('att_merged', '2026-11-20T10:01:00Z', { pr: { number: 7, state: 'merged' } }),
    started('att_reviewed', '2026-11-20T09:00:00Z'),
    ended('att_reviewed', '2026-11-20T10:00:00Z'),
    event('review.started', '2026-11-20T10:05:00Z', { review: 'rev_1', attempt: 'att_reviewed', route: SONNET, tier: 'sonnet-high', override: true }),
    event('review.ended', '2026-11-20T10:30:00Z', { review: 'rev_1', via: 'exit', exitCode: 0 }),
    started('att_open', '2026-11-20T09:00:00Z'),
  ]);

  const byId = Object.fromEntries(attempts.map((attempt) => [attempt.id, attempt]));
  assert.equal(byId['att_done']?.reviewable, true);
  assert.equal(byId['att_marked']?.reviewable, true, 'done given later with cph mark counts');
  assert.equal(byId['att_merged']?.reviewable, false);
  assert.equal(byId['att_open']?.reviewable, false);
  assert.equal(byId['att_reviewed']?.reviewable, false);
  assert.equal(byId['att_reviewed']?.review?.id, 'rev_1');
  assert.equal(byId['att_reviewed']?.review?.open, false);
  assert.equal(byId['att_reviewed']?.review?.override, true);
  assert.deepEqual(reviews.map((review) => review.attempt), ['att_reviewed']);
  assert.equal(byId['att_done']?.review, null);
});

function reviewStarted(review: string, attempt: string, ts: string): StoredEvent {
  return event('review.started', ts, { review, attempt, route: SONNET, tier: 'sonnet-high', override: false });
}

function reviewObserved(review: string, ts: string, patch: Record<string, unknown> = {}): StoredEvent {
  return event('review.observed', ts, {
    review,
    transcripts: [{ path: 'a.jsonl', sha256: 'abc', copiedTo: 'blobs/abc.zst', subagent: false }],
    followUpTurns: 0,
    commits: { harness: [], hand: [], uncertain: false },
    ...patch,
  });
}

test('a Review is graded by the Attempt rule from its own snapshot, apart from the Attempt Grade', () => {
  const { attempts, reviews } = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z'),
    observedEvent('att_1', '2026-11-20T10:01:00Z', { followUpTurns: 0 }),

    reviewStarted('rev_clean', 'att_1', '2026-11-20T10:05:00Z'),
    reviewObserved('rev_clean', '2026-11-20T10:30:00Z', { followUpTurns: 2 }),
    event('review.ended', '2026-11-20T10:31:00Z', { review: 'rev_clean', via: 'exit', exitCode: 0 }),

    started('att_2', '2026-11-20T09:00:00Z'),
    ended('att_2', '2026-11-20T10:00:00Z'),
    reviewStarted('rev_follow_ups', 'att_2', '2026-11-20T10:05:00Z'),
    reviewObserved('rev_follow_ups', '2026-11-20T10:30:00Z', { followUpTurns: 3 }),
    event('review.ended', '2026-11-20T10:31:00Z', { review: 'rev_follow_ups', via: 'exit', exitCode: 0 }),

    started('att_3', '2026-11-20T09:00:00Z'),
    ended('att_3', '2026-11-20T10:00:00Z'),
    observedEvent('att_3', '2026-11-20T10:01:00Z', { followUpTurns: 0 }),
    reviewStarted('rev_hand', 'att_3', '2026-11-20T10:05:00Z'),
    reviewObserved('rev_hand', '2026-11-20T10:30:00Z', {
      commits: { harness: ['a'.repeat(40)], hand: ['b'.repeat(40)], uncertain: false },
    }),
    event('review.ended', '2026-11-20T10:31:00Z', { review: 'rev_hand', via: 'exit', exitCode: 0 }),

    started('att_4', '2026-11-20T09:00:00Z'),
    ended('att_4', '2026-11-20T10:00:00Z'),
    reviewStarted('rev_open', 'att_4', '2026-11-20T10:05:00Z'),
    reviewObserved('rev_open', '2026-11-20T10:30:00Z'),

    started('att_5', '2026-11-20T09:00:00Z'),
    ended('att_5', '2026-11-20T10:00:00Z'),
    reviewStarted('rev_unobserved', 'att_5', '2026-11-20T10:05:00Z'),
    event('review.ended', '2026-11-20T10:31:00Z', { review: 'rev_unobserved', via: 'exit', exitCode: 0 }),

    started('att_6', '2026-11-20T09:00:00Z'),
    ended('att_6', '2026-11-20T10:00:00Z'),
    reviewStarted('rev_no_transcript', 'att_6', '2026-11-20T10:05:00Z'),
    reviewObserved('rev_no_transcript', '2026-11-20T10:30:00Z', { transcripts: [] }),
    event('review.ended', '2026-11-20T10:31:00Z', { review: 'rev_no_transcript', via: 'exit', exitCode: 0 }),

    started('att_7', '2026-11-20T09:00:00Z'),
    ended('att_7', '2026-11-20T10:00:00Z'),
    reviewStarted('rev_uncertain', 'att_7', '2026-11-20T10:05:00Z'),
    reviewObserved('rev_uncertain', '2026-11-20T10:30:00Z', {
      commits: { harness: ['a'.repeat(40)], hand: [], uncertain: true },
    }),
    event('review.ended', '2026-11-20T10:31:00Z', { review: 'rev_uncertain', via: 'sighup', exitCode: null }),
  ]);

  assert.deepEqual(
    reviews.map((review) => [review.id, review.grade]),
    [
      ['rev_clean', 'clean'],
      ['rev_follow_ups', 'assisted'],
      ['rev_hand', 'assisted'],
      ['rev_open', null],
      ['rev_unobserved', null],
      ['rev_no_transcript', null],
      ['rev_uncertain', null],
    ],
  );
  assert.equal(reviews.find((review) => review.id === 'rev_uncertain')?.commitsUncertain, true);
  // The Review's evidence never touches the Attempt's Grade.
  assert.equal(attempts.find((attempt) => attempt.id === 'att_3')?.grade, 'clean');
  assert.equal(attempts.find((attempt) => attempt.id === 'att_1')?.review?.grade, 'clean');
});

test('a stored Review result with no Defect count projects to an unknown one, not zero', () => {
  const observed = (review: string, attempt: string, reviewResult: Record<string, unknown>) => [
    started(attempt, '2026-11-20T09:00:00Z'),
    ended(attempt, '2026-11-20T10:00:00Z'),
    reviewStarted(review, attempt, '2026-11-20T10:05:00Z'),
    reviewObserved(review, '2026-11-20T10:30:00Z', { reviewResult }),
  ];
  const { reviews } = project([
    ...observed('rev_old', 'att_1', { fixed: 2, judgementCalls: 1, applied: 1 }),
    ...observed('rev_none', 'att_2', { fixed: 2, judgementCalls: 1, applied: 1, defects: null }),
    ...observed('rev_zero', 'att_3', { fixed: 2, judgementCalls: 1, applied: 1, defects: 0 }),
    ...observed('rev_one', 'att_4', { fixed: 2, judgementCalls: 1, applied: 1, defects: 1 }),
  ]);

  assert.deepEqual(
    reviews.map((review) => [review.id, review.reviewResult?.defects]),
    [
      ['rev_old', null],
      ['rev_none', null],
      ['rev_zero', 0],
      ['rev_one', 1],
    ],
  );
});

function verdict(attempt: string, ts: string, patch: Record<string, unknown> = {}): StoredEvent {
  return event('grader.verdict', ts, {
    attempt,
    run: 'run_1',
    grade: 'clean',
    blame: 'none',
    reason: 'did the work',
    confidence: 'high',
    promptVersion: 1,
    transcriptSha256: 'abc',
    ...patch,
  });
}

test('effective Blame is mine when I gave one, else the grader\'s marked inferred', () => {
  const { attempts } = project([
    started('att_mine', '2026-11-20T09:00:00Z'),
    ended('att_mine', '2026-11-20T10:00:00Z', { reason: 'abandoned', blame: 'spec' }),
    verdict('att_mine', '2026-11-21T09:00:00Z', { grade: 'failed', blame: 'route' }),
    started('att_inferred', '2026-11-20T09:00:00Z'),
    ended('att_inferred', '2026-11-20T10:00:00Z', { reason: 'abandoned' }),
    verdict('att_inferred', '2026-11-21T09:00:00Z', { grade: 'failed', blame: 'environment' }),
    started('att_none', '2026-11-20T09:00:00Z'),
    ended('att_none', '2026-11-20T10:00:00Z', { reason: 'escalated' }),
    verdict('att_none', '2026-11-21T09:00:00Z', { grade: 'failed', blame: 'none' }),
    started('att_ungraded', '2026-11-20T09:00:00Z'),
    ended('att_ungraded', '2026-11-20T10:00:00Z', { reason: 'escalated' }),
  ]);
  const byId = Object.fromEntries(attempts.map((attempt) => [attempt.id, attempt]));

  assert.deepEqual(byId['att_mine']?.effectiveBlame, { blame: 'spec', inferred: false });
  assert.equal(byId['att_mine']?.blame, 'spec', 'my Blame is never overwritten');
  assert.deepEqual(byId['att_inferred']?.effectiveBlame, { blame: 'environment', inferred: true });
  assert.equal(byId['att_inferred']?.blame, null);
  assert.deepEqual(byId['att_none']?.effectiveBlame, { blame: null, inferred: false });
  assert.deepEqual(byId['att_ungraded']?.effectiveBlame, { blame: null, inferred: false });
});

test('the newest Grader verdict at the current prompt version sits beside Grade v1 and never replaces it', () => {
  const { attempts } = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z', { reason: 'escalated' }),
    verdict('att_1', '2026-11-22T09:00:00Z', { grade: 'assisted', promptVersion: 1 }),
    verdict('att_1', '2026-11-21T09:00:00Z', { grade: 'clean', promptVersion: 1 }),
    verdict('att_1', '2026-11-23T09:00:00Z', { grade: 'failed', promptVersion: 0 }),
  ]);
  const attempt = attempts[0];
  assert.equal(attempt?.grade, 'failed');
  assert.equal(attempt?.verdict?.grade, 'assisted');
  assert.equal(attempt?.verdicts.length, 3);
});

test('a verdict from an older prompt is stale: no inferred Blame, and the Attempt needs grading', () => {
  const { attempts } = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z', { reason: 'escalated' }),
    verdict('att_1', '2026-11-21T09:00:00Z', { grade: 'failed', blame: 'environment', promptVersion: 0 }),
  ]);
  const attempt = attempts[0]!;
  assert.equal(attempt.verdict, null);
  assert.deepEqual(attempt.effectiveBlame, { blame: null, inferred: false });
  assert.equal(needsGrading(attempt), true);
});

test('an Attempt is gradable once escalated or abandoned, or done with its PR merged', () => {
  const observed = (attempt: string, ts: string, state: string | null): StoredEvent =>
    event('attempt.observed', ts, {
      attempt,
      transcripts: [{ path: '/t.jsonl', sha256: 'aaa', copiedTo: 'blobs/aaa.zst', subagent: false }],
      commits: { harness: [], hand: [], uncertain: false },
      followUpTurns: 0,
      pr: state === null ? null : { url: 'u', number: 1, state, mergedAt: null, mergeSha: null },
    });
  const { attempts } = project([
    started('att_escalated', '2026-11-20T09:00:00Z'),
    ended('att_escalated', '2026-11-20T10:00:00Z', { reason: 'escalated' }),
    started('att_merged', '2026-11-20T09:00:00Z'),
    ended('att_merged', '2026-11-20T10:00:00Z'),
    observed('att_merged', '2026-11-20T11:00:00Z', 'merged'),
    started('att_closed', '2026-11-20T09:00:00Z'),
    ended('att_closed', '2026-11-20T10:00:00Z'),
    observed('att_closed', '2026-11-20T11:00:00Z', 'closed'),
    started('att_open_pr', '2026-11-20T09:00:00Z'),
    ended('att_open_pr', '2026-11-20T10:00:00Z'),
    observed('att_open_pr', '2026-11-20T11:00:00Z', 'open'),
    started('att_unmarked', '2026-11-20T09:00:00Z'),
    ended('att_unmarked', '2026-11-20T10:00:00Z', { reason: null, via: 'sighup' }),
    started('att_in_flight', '2026-11-20T09:00:00Z'),
  ]);
  assert.deepEqual(
    attempts.filter((attempt) => attempt.gradable).map((attempt) => attempt.id),
    ['att_escalated', 'att_merged'],
  );
});

function session(
  id: string,
  kind: 'grill' | 'triage' | 'wayfinder',
  issue: number | null,
  ts: string,
): StoredEvent {
  return event('session.started', ts, {
    session: id,
    kind,
    project: { repo: 'acme/widgets' },
    issue,
    worktree: '/w/main',
    route: SONNET,
  });
}

function sessionObserved(id: string, ts: string, patch: Record<string, unknown> = {}): StoredEvent {
  return event('session.observed', ts, { session: id, tokens: [], ...patch });
}

test('a Review\'s own cost is a Ticket part, never the Attempt\'s cost', () => {
  const projection = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z'),
    observedEvent('att_1', '2026-11-20T10:01:00Z', { notionalCostUSD: 1 }),
    reviewStarted('rev_1', 'att_1', '2026-11-20T10:05:00Z'),
    reviewObserved('rev_1', '2026-11-20T10:30:00Z', { notionalCostUSD: 2.5 }),
    event('review.ended', '2026-11-20T10:31:00Z', { review: 'rev_1', via: 'exit', exitCode: 0 }),
  ]);

  assert.equal(projection.attempts[0]?.cost.notionalCostUSD, 1);
  assert.equal(projection.reviews[0]?.cost.notionalCostUSD, 2.5);
  const ticket = projection.tickets[0]!;
  assert.equal(ticket.parts.reviews.notionalCostUSD, 2.5);
  assert.equal(ticket.cost.notionalCostUSD, 3.5);
});

test('a Planning session keyed to a Ticket is part of its cost, but a wayfinder session never is', () => {
  const projection = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z'),
    observedEvent('att_1', '2026-11-20T10:01:00Z', { notionalCostUSD: 1 }),
    session('ses_triage', 'triage', 42, '2026-11-20T09:30:00Z'),
    event('session.ended', '2026-11-20T10:00:00Z', { session: 'ses_triage', via: 'exit', exitCode: 0 }),
    sessionObserved('ses_triage', '2026-11-20T10:01:00Z', { notionalCostUSD: 4 }),
    session('ses_wayfinder', 'wayfinder', 42, '2026-11-20T11:00:00Z'),
    sessionObserved('ses_wayfinder', '2026-11-20T12:00:00Z', { notionalCostUSD: 8 }),
    session('ses_other', 'triage', 43, '2026-11-20T13:00:00Z'),
    sessionObserved('ses_other', '2026-11-20T14:00:00Z', { notionalCostUSD: 16 }),
  ]);

  assert.deepEqual(projection.tickets.map((ticket) => [ticket.key, ticket.attemptIds]), [['acme/widgets#42', ['att_1']]]);
  const ticket = projection.tickets[0]!;
  assert.deepEqual(
    [ticket.parts.planning.notionalCostUSD, ticket.parts.attempts.notionalCostUSD, ticket.parts.reviews.notionalCostUSD],
    [4, 1, 0],
  );
  assert.equal(ticket.cost.notionalCostUSD, 5, 'the total is its parts, with the wayfinder session left out');
  assert.equal(projection.sessions.find((entry) => entry.id === 'ses_wayfinder')?.cost.notionalCostUSD, 8);
  assert.deepEqual(projection.attempts.map((attempt) => attempt.id), ['att_1']);
});

const FLASH = { harness: 'dsh-tui', harnessVersion: '0.20.1', model: 'deepseek-flash', effort: 'high' };
const M = 1_000_000;

function bucket(hour: string, model: string, counts: Partial<Record<'inputMiss' | 'inputHit' | 'cacheWrite' | 'output', number>>) {
  return { hour, model, inputMiss: 0, inputHit: 0, cacheWrite: 0, output: 0, ...counts };
}

/** One DeepSeek Attempt whose snapshot holds the given token buckets. */
function flashAttempt(tokens: unknown[], patch: Record<string, unknown> = {}) {
  return project([
    started('att_1', '2026-11-20T01:00:00Z', { route: FLASH, tier: 'flash-high' }),
    ended('att_1', '2026-11-20T12:00:00Z'),
    event('attempt.observed', '2026-11-20T12:01:00Z', { attempt: 'att_1', tokens, notionalCostUSD: 0, ...patch }),
  ]).attempts[0]!;
}

test('DeepSeek dollars price each token bucket at the peak rate on a weekday peak hour', () => {
  // Friday 08:00 UTC is peak: $0.30 per 1M missed input, $0.006 per 1M cache hit, $1.20 per 1M output.
  const attempt = flashAttempt([
    bucket('2026-11-20T08:00:00Z', 'deepseek-flash', { inputMiss: M, inputHit: M, output: M }),
  ]);

  assert.equal(attempt.cost.deepseekUSD, 1.506);
});

test('DeepSeek dollars use half rates outside peak hours, on weekends and for the hour after peak ends', () => {
  const attempt = flashAttempt([
    // 10:00 UTC Friday is the first off-peak hour after the morning peak.
    bucket('2026-11-20T10:00:00Z', 'deepseek-flash', { inputMiss: M, inputHit: M, output: M }),
    // Saturday 08:00 UTC is off-peak all day: $0.60 per 1M output.
    bucket('2026-11-21T08:00:00Z', 'deepseek-flash', { output: 2 * M }),
  ]);

  // $0.15 + $0.003 + $0.60 for the first bucket, $1.20 for the second.
  assert.equal(attempt.cost.deepseekUSD, 1.953);
});

test('a DeepSeek model the price table lacks is counted as unpriced tokens, not guessed at', () => {
  const attempt = flashAttempt([
    bucket('2026-11-20T08:00:00Z', 'deepseek-mystery', { inputMiss: 10, output: 5 }),
    bucket('2026-11-20T08:00:00Z', 'deepseek-flash', { output: M }),
  ]);

  assert.equal(attempt.cost.deepseekUSD, 1.2);
  assert.equal(attempt.cost.unpricedTokens, 15);
});

test('a retired DeepSeek model name is billed at the model that serves it', () => {
  const attempt = flashAttempt([bucket('2026-11-20T08:00:00Z', 'deepseek-v4-flash', { output: M })]);

  assert.equal(attempt.cost.deepseekUSD, 1.2);
  assert.equal(attempt.cost.unpricedTokens, 0);
});

test('DeepSeek Pro is priced at its own rates, with cache writes as missed input', () => {
  // Peak: $1.32 per 1M missed input (cache writes count as missed), $3.96 per 1M output.
  const attempt = flashAttempt([bucket('2026-11-20T02:00:00Z', 'deepseek-v4-pro', { inputMiss: M, cacheWrite: M, output: M })]);

  assert.equal(attempt.cost.deepseekUSD, 6.6);
});

test('Claude tokens never turn into DeepSeek dollars; the notional dollars and quota sit apart', () => {
  const attempt = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z'),
    event('attempt.observed', '2026-11-20T10:01:00Z', {
      attempt: 'att_1',
      tokens: [bucket('2026-11-20T09:00:00Z', 'claude-sonnet-5-5', { inputMiss: M, output: M })],
      notionalCostUSD: 3.25,
      quota: { sevenDay: { startPct: 10, endPct: 14.5, rolledOver: false } },
    }),
  ]).attempts[0]!;

  assert.deepEqual(attempt.cost, { sevenDayPct: 4.5, sevenDayMeasured: 1, deepseekUSD: 0, notionalCostUSD: 3.25, unpricedTokens: 0 });
});

test('an Attempt with no snapshot costs nothing and has no resolved model', () => {
  const attempt = project([started('att_1', '2026-11-20T09:00:00Z')]).attempts[0]!;

  assert.deepEqual(attempt.cost, { sevenDayPct: null, sevenDayMeasured: 0, deepseekUSD: 0, notionalCostUSD: 0, unpricedTokens: 0 });
  assert.equal(attempt.resolvedModel, null);
});

test('the resolved model is the one with the most tokens, not the alias the Route pinned', () => {
  const attempt = flashAttempt([
    bucket('2026-11-20T08:00:00Z', 'deepseek-flash', { output: 500 }),
    bucket('2026-11-20T09:00:00Z', 'deepseek-flash', { output: 400 }),
    bucket('2026-11-20T09:00:00Z', 'deepseek-v4-pro', { output: 800 }),
  ]);

  assert.equal(attempt.resolvedModel, 'deepseek-flash');
});

test('Ticket cost sums every Attempt, with the winning Attempt\'s cost alongside', () => {
  const opus = { ...SONNET, model: 'claude-opus-5-5', effort: 'medium' };
  const [ticket] = project([
    started('att_1', '2026-11-20T09:00:00Z', { route: FLASH, tier: 'flash-high' }),
    ended('att_1', '2026-11-20T10:00:00Z', { reason: 'escalated' }),
    event('attempt.observed', '2026-11-20T10:01:00Z', {
      attempt: 'att_1',
      tokens: [bucket('2026-11-20T08:00:00Z', 'deepseek-flash', { output: M })],
      notionalCostUSD: 0,
    }),
    started('att_2', '2026-11-20T10:05:00Z', { route: opus, tier: 'opus-medium', prevAttempt: 'att_1' }),
    ended('att_2', '2026-11-20T11:00:00Z'),
    event('attempt.observed', '2026-11-20T11:01:00Z', {
      attempt: 'att_2',
      tokens: [],
      notionalCostUSD: 2.5,
      quota: { sevenDay: { startPct: 20, endPct: 23, rolledOver: false } },
    }),
  ]).tickets;

  assert.deepEqual(ticket?.cost, { sevenDayPct: 3, sevenDayMeasured: 1, deepseekUSD: 1.2, notionalCostUSD: 2.5, unpricedTokens: 0 });
  assert.equal(ticket?.winning?.attempt, 'att_2');
  assert.deepEqual(ticket?.winning?.cost, { sevenDayPct: 3, sevenDayMeasured: 1, deepseekUSD: 0, notionalCostUSD: 2.5, unpricedTokens: 0 });
});

test('a Ticket with no done Attempt has no winning Attempt, but still has a cost', () => {
  const [ticket] = project([
    started('att_1', '2026-11-20T09:00:00Z', { route: FLASH, tier: 'flash-high' }),
    ended('att_1', '2026-11-20T10:00:00Z', { reason: 'abandoned' }),
    event('attempt.observed', '2026-11-20T10:01:00Z', {
      attempt: 'att_1',
      tokens: [bucket('2026-11-20T08:00:00Z', 'deepseek-flash', { output: M })],
      notionalCostUSD: 0,
    }),
  ]).tickets;

  assert.equal(ticket?.winning, null);
  assert.equal(ticket?.cost.deepseekUSD, 1.2);
});

test('the winning Attempt prefers one whose PR merged over a newer done one that did not', () => {
  const [ticket] = project([
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z'),
    event('attempt.observed', '2026-11-20T10:01:00Z', { attempt: 'att_1', tokens: [], pr: { state: 'merged' } }),
    started('att_2', '2026-11-20T10:05:00Z', { prevAttempt: 'att_1' }),
    ended('att_2', '2026-11-20T11:00:00Z'),
    event('attempt.observed', '2026-11-20T11:01:00Z', { attempt: 'att_2', tokens: [], pr: { state: 'closed' } }),
  ]).tickets;

  assert.equal(ticket?.winning?.attempt, 'att_1');
});

/** A Resume of one record, as the wrapper logs it. */
function resumed(family: string, id: string, ts: string, patch: Record<string, unknown> = {}): StoredEvent {
  return event(`${family}.resumed`, ts, { [family]: id, conversation: 'conv-1', trigger: 'asked', ...patch });
}

test('a Resume reopens an ended Attempt, and the next end after it is the one that counts', () => {
  const log = [
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z', { via: 'sighup', reason: null }),
    resumed('attempt', 'att_1', '2026-11-20T11:00:00Z'),
  ];
  const reopened = project(log).attempts;
  assert.equal(reopened.length, 1);
  assert.equal(reopened[0]?.open, true);
  assert.equal(reopened[0]?.ended, null);
  assert.equal(reopened[0]?.unmarked, false);
  assert.equal(reopened[0]?.closedTab, false);

  const [attempt] = project([
    ...log,
    ended('att_1', '2026-11-20T12:00:00Z', { reason: 'done' }),
    ended('att_1', '2026-11-20T13:00:00Z', { reason: 'abandoned' }),
  ]).attempts;
  assert.equal(attempt?.open, false);
  assert.equal(attempt?.endReason, 'done');
  assert.equal(attempt?.ended?.ts, '2026-11-20T12:00:00Z');
});

test('a Resume reopens an ended Review or recorded session, and leaves its Attempt ended', () => {
  const session = { project: { repo: 'acme/widgets' }, issue: 42, worktree: '/w', route: SONNET };
  const log = [
    started('att_1', '2026-11-20T09:00:00Z'),
    ended('att_1', '2026-11-20T10:00:00Z', { via: 'review' }),
    event('review.started', '2026-11-20T10:00:00Z', { review: 'rev_1', attempt: 'att_1', route: SONNET, tier: 'sonnet-high' }),
    event('review.ended', '2026-11-20T10:10:00Z', { review: 'rev_1', via: 'exit', exitCode: 1 }),
    event('session.started', '2026-11-20T09:00:00Z', { session: 'ses_1', kind: 'triage', ...session }),
    event('session.ended', '2026-11-20T09:10:00Z', { session: 'ses_1', via: 'exit', exitCode: 1 }),
    event('session.observed', '2026-11-20T09:11:00Z', { session: 'ses_1' }),
    resumed('review', 'rev_1', '2026-11-20T10:20:00Z'),
    resumed('session', 'ses_1', '2026-11-20T10:20:00Z'),
  ];
  const open = project(log);
  assert.equal(open.reviews[0]?.open, true);
  assert.equal(open.reviews[0]?.ended, null);
  assert.equal(open.attempts[0]?.open, false);
  assert.equal(open.sessions[0]?.open, true);
  assert.equal(open.sessions[0]?.settled, false);

  const closed = project([
    ...log,
    event('review.ended', '2026-11-20T10:30:00Z', { review: 'rev_1', via: 'exit', exitCode: 0 }),
    event('session.ended', '2026-11-20T10:30:00Z', { session: 'ses_1', via: 'exit', exitCode: 0 }),
  ]);
  assert.equal(closed.reviews[0]?.ended?.ts, '2026-11-20T10:30:00Z');
  assert.equal(closed.sessions[0]?.ended?.ts, '2026-11-20T10:30:00Z');
});

test('a store.damaged marker changes nothing in what is projected', () => {
  const events = [started('att_1', '2026-11-20T09:00:00Z'), ended('att_1', '2026-11-20T10:00:00Z')];

  assert.deepEqual(
    project([events[0]!, event('store.damaged', '2026-11-20T09:30:00Z', {}), events[1]!]),
    project(events),
  );
});
