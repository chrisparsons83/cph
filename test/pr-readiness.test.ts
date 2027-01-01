import assert from 'node:assert/strict';
import { test } from 'node:test';

import { judgePr, type PrFacts, type PrWork } from '../src/pr-readiness.js';

/** A PR that is clean on GitHub, with no checks and no review decision. */
const CLEAN: PrFacts = {
  state: 'OPEN',
  ci: null,
  mergeable: 'MERGEABLE',
  mergeState: 'CLEAN',
  reviewDecision: null,
  draft: false,
  unresolvedThreads: 0,
  threadsUnread: false,
  baseRef: 'main',
};
const IDLE: PrWork = { attempt: false, review: false };

/** The verdict and reasons of a PR that is `CLEAN` but for `patch`, on a Ticket with an Attempt's PR. */
function judged(patch: Partial<PrFacts> = {}, work: PrWork = IDLE): [string, string[]] {
  const readiness = judgePr({ ...CLEAN, ...patch }, work, 'attempt');
  assert.ok(readiness !== null);
  return [readiness.verdict, readiness.reasons];
}

test('a clean PR with no checks and no review decision is ready to merge', () => {
  assert.deepEqual(judged(), ['ready', ['Ready to merge']]);
  assert.deepEqual(judged({ ci: 'SUCCESS', reviewDecision: 'APPROVED' }), ['ready', ['Ready to merge']]);
});

test('each thing in the way blocks the PR, and several are listed in order', () => {
  assert.deepEqual(judged({ ci: 'FAILURE' }), ['blocked', ['CI failed']]);
  assert.deepEqual(judged({ ci: 'ERROR' }), ['blocked', ['CI failed']]);
  assert.deepEqual(judged({ mergeable: 'CONFLICTING' }), ['blocked', ['Conflicts']]);
  assert.deepEqual(judged({ reviewDecision: 'CHANGES_REQUESTED' }), ['blocked', ['Changes requested']]);
  assert.deepEqual(judged({ unresolvedThreads: 1 }), ['blocked', ['1 unresolved thread']]);
  assert.deepEqual(judged({ unresolvedThreads: 2 }), ['blocked', ['2 unresolved threads']]);
  assert.deepEqual(judged({ draft: true }), ['blocked', ['Draft']]);
  assert.deepEqual(
    judged({ draft: true, unresolvedThreads: 2, reviewDecision: 'CHANGES_REQUESTED', mergeable: 'CONFLICTING', ci: 'FAILURE' }),
    ['blocked', ['CI failed', 'Conflicts', 'Changes requested', '2 unresolved threads', 'Draft']],
  );
});

test('running CI, an unworked-out merge and unfinished work each make the PR wait, listed in order', () => {
  assert.deepEqual(judged({ ci: 'PENDING' }), ['waiting', ['CI running']]);
  assert.deepEqual(judged({ ci: 'EXPECTED' }), ['waiting', ['CI running']]);
  assert.deepEqual(judged({ mergeable: 'UNKNOWN' }), ['waiting', ['Checking for conflicts']]);
  assert.deepEqual(judged({}, { attempt: true, review: false }), ['waiting', ['Attempt in flight']]);
  assert.deepEqual(judged({}, { attempt: false, review: true }), ['waiting', ['Review in flight']]);
  assert.deepEqual(judged({ ci: 'PENDING', mergeable: 'UNKNOWN' }, { attempt: true, review: true }), [
    'waiting',
    ['CI running', 'Checking for conflicts', 'Attempt in flight', 'Review in flight'],
  ]);
  // Blocked beats waiting, and lists only what blocks.
  assert.deepEqual(judged({ ci: 'PENDING', draft: true }), ['blocked', ['Draft']]);
});

test('a merge GitHub blocks or finds behind is said only when nothing else explains it', () => {
  assert.deepEqual(judged({ mergeState: 'BLOCKED' }), ['blocked', ['GitHub blocks the merge']]);
  assert.deepEqual(judged({ mergeState: 'BEHIND', baseRef: 'release' }), ['blocked', ['Behind release']]);
  assert.deepEqual(judged({ mergeState: 'BLOCKED', ci: 'PENDING' }), ['waiting', ['CI running']]);
  assert.deepEqual(judged({ mergeState: 'BEHIND' }, { attempt: false, review: true }), ['waiting', ['Review in flight']]);
  assert.deepEqual(judged({ mergeState: 'BLOCKED', unresolvedThreads: 1 }), ['blocked', ['1 unresolved thread']]);
});

test('a merged or closed Attempt PR says so whatever else is true, and a Linked PR has no readiness', () => {
  assert.deepEqual(judged({ state: 'MERGED', ci: 'FAILURE' }, { attempt: true, review: true }), ['merged', ['Merged on GitHub']]);
  assert.deepEqual(judged({ state: 'CLOSED' }), ['closed', ['Closed on GitHub']]);
  assert.equal(judgePr({ ...CLEAN, state: 'MERGED' }, IDLE, 'linked'), null);
  assert.equal(judgePr({ ...CLEAN, state: 'CLOSED' }, IDLE, 'linked'), null);
  assert.equal(judgePr(CLEAN, IDLE, 'linked')?.verdict, 'ready');
});

test('a PR with threads left unread is never ready, and counts the unresolved ones as a floor', () => {
  assert.deepEqual(judged({ threadsUnread: true }), ['unknown', ['Over 100 review threads']]);
  assert.deepEqual(judged({ threadsUnread: true, unresolvedThreads: 1 }), ['blocked', ['1+ unresolved threads']]);
  assert.deepEqual(judged({ threadsUnread: true, ci: 'PENDING' }), ['waiting', ['CI running']]);
});

test('a PR GitHub did not answer for is unknown, with no facts', () => {
  assert.deepEqual(judgePr(null, { attempt: true, review: false }, 'linked'), {
    verdict: 'unknown',
    reasons: ['PR status unknown'],
    facts: null,
  });
  assert.deepEqual(judgePr(CLEAN, IDLE, 'attempt')?.facts, CLEAN);
});
