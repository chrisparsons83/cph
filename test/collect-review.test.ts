import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { DshSessionFixture } from './helpers/dsh-session.js';
import { createTestEnv, type TestEnv } from './helpers/harness.js';

const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };
const OPUS = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-opus-5-5', effort: 'high' };

let seq = 0;
function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_${seq}`, ts, type, ...body });
}

function start(env: TestEnv, attempt: string, ts: string, patch: Record<string, unknown> = {}): void {
  append(env, 'attempt.started', ts, {
    attempt,
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    phase: 'build',
    worktree: env.worktree,
    branch: 'issue-42',
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: 'pinned' },
    route: SONNET,
    tier: 'sonnet-high',
    ladderVersion: 1,
    tags: [],
    prevAttempt: null,
    escalation: null,
    ...patch,
  });
}

function end(env: TestEnv, attempt: string, ts: string): void {
  append(env, 'attempt.ended', ts, { attempt, via: 'menu', reason: 'done', blame: null });
}

/** A Review starting where the branch's HEAD is now, as the wrapper records it. */
function startReview(env: TestEnv, review: string, attempt: string, ts: string, head: string | null): void {
  append(env, 'review.started', ts, {
    review,
    attempt,
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    worktree: env.worktree,
    branch: 'issue-42',
    head,
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: 'rev-pinned', claudeConfigDir: env.claudeConfig },
    route: OPUS,
    tier: 'opus-high',
    ladderVersion: 1,
    tags: [],
    override: false,
  });
}

function endReview(env: TestEnv, review: string, ts: string): void {
  append(env, 'review.ended', ts, { review, via: 'exit', exitCode: 0 });
}

const T0 = Date.parse('2026-11-20T10:05:00.000Z');
function at(minutes: number): string {
  return new Date(T0 + minutes * 60 * 1000).toISOString();
}

function snapshot(env: TestEnv, type: 'attempt.observed' | 'review.observed', key: string, id: string) {
  const latest = env.events().filter((event) => event['type'] === type && event[key] === id).at(-1);
  assert.ok(latest, `no ${type} for ${id}`);
  return latest;
}

function git(env: TestEnv, args: string[]): string {
  return execFileSync('git', args, { cwd: env.worktree, encoding: 'utf8' }).trim();
}

function commit(env: TestEnv, file: string, message: string): string {
  writeFileSync(join(env.worktree, file), `${message}\n`);
  git(env, ['add', file]);
  git(env, ['commit', '-m', message]);
  return git(env, ['rev-parse', 'HEAD']);
}

/** A session in which the Harness ran one `git commit` that printed this SHA. */
function committingSession(env: TestEnv, sessionId: string, minute: number, sha: string, subject: string): SessionFixture {
  return new SessionFixture(env.claudeConfig, env.worktree, sessionId)
    .toolCall(at(minute), `toolu_${sessionId}`, 'Bash', { command: `git commit -m "${subject}"` })
    .toolResult(at(minute), `toolu_${sessionId}`, `[issue-42 ${sha.slice(0, 7)}] ${subject}\n 1 file changed\n`);
}

test('cph collect ends the Attempt at its Review and collects the Review over its own window', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const base = git(env, ['rev-parse', 'HEAD']);
  start(env, 'att_1', at(0), { base: { branch: 'main', sha: base } });
  end(env, 'att_1', at(30));

  const attemptSha = commit(env, 'attempt.txt', 'add the widget');
  const attemptHand = commit(env, 'attempt-hand.txt', 'tidy the widget by hand');
  startReview(env, 'rev_1', 'att_1', at(40), git(env, ['rev-parse', 'HEAD']));
  const reviewSha = commit(env, 'review.txt', 'fix a rule break');
  const reviewHand = commit(env, 'review-hand.txt', 'my own fix after the review');

  // The Attempt's session: three messages after the Review started must not count for the Attempt.
  committingSession(env, 'attempt-session', 2, attemptSha, 'add the widget')
    .human(at(1), 'build it')
    .human(at(5), 'also this')
    .human(at(41), 'chat in the old tab 1')
    .human(at(42), 'chat in the old tab 2')
    .human(at(43), 'chat in the old tab 3')
    .write();
  // The Review's own, fresh conversation.
  committingSession(env, 'review-session', 45, reviewSha, 'fix a rule break')
    .human(at(41), '/review 42')
    .human(at(46), 'one more thing')
    .write();

  const result = await env.runCli(['collect']);
  assert.equal(result.code, 0, result.output);

  const attempt = snapshot(env, 'attempt.observed', 'attempt', 'att_1');
  assert.equal(attempt['followUpTurns'], 1);
  assert.deepEqual(attempt['commits'], { harness: [attemptSha], hand: [attemptHand], uncertain: false });

  const review = snapshot(env, 'review.observed', 'review', 'rev_1');
  // The three old-tab messages, the `/review 42` prompt and 'one more thing' are all after its start: 5 turns, 4 of them Follow-ups.
  assert.equal(review['humanTurns'], 5);
  assert.equal(review['followUpTurns'], 4);
  assert.deepEqual(review['commits'], { harness: [reviewSha], hand: [reviewHand], uncertain: false });
  assert.equal((review['collector'] as { version: number }).version, 6);
});

test('cph collect ends a Review at the next Attempt started in the same worktree', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30));
  startReview(env, 'rev_1', 'att_1', at(40), git(env, ['rev-parse', 'HEAD']));
  endReview(env, 'rev_1', at(50));
  start(env, 'att_2', at(60));

  new SessionFixture(env.claudeConfig, env.worktree, 'later')
    .human(at(41), '/review 42')
    .human(at(70), 'belongs to the next Attempt')
    .write();

  await env.runCli(['collect', '--all']);
  const review = snapshot(env, 'review.observed', 'review', 'rev_1');
  assert.equal(review['humanTurns'], 1);
});

test('cph collect leaves an Attempt with no Review as it was, and writes no Review snapshot', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const base = git(env, ['rev-parse', 'HEAD']);
  start(env, 'att_1', at(0), { base: { branch: 'main', sha: base } });
  end(env, 'att_1', at(30));
  const sha = commit(env, 'a.txt', 'add the widget');
  committingSession(env, 'solo', 2, sha, 'add the widget').human(at(1), 'build it').human(at(50), 'later').write();

  await env.runCli(['collect']);
  const attempt = snapshot(env, 'attempt.observed', 'attempt', 'att_1');
  assert.equal(attempt['humanTurns'], 2);
  assert.deepEqual(attempt['commits'], { harness: [sha], hand: [], uncertain: false });
  assert.equal(env.events().filter((event) => event['type'] === 'review.observed').length, 0);
});

test('cph collect collects the Attempt again once a Review has started', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30));
  new SessionFixture(env.claudeConfig, env.worktree, 'one')
    .human(at(1), 'build it')
    .human(at(41), 'after the Review started')
    .write();

  await env.runCli(['collect']);
  assert.equal(snapshot(env, 'attempt.observed', 'attempt', 'att_1')['humanTurns'], 2);

  startReview(env, 'rev_1', 'att_1', at(40), null);
  await env.runCli(['collect']);
  assert.equal(snapshot(env, 'attempt.observed', 'attempt', 'att_1')['humanTurns'], 1);
});

test('cph collect splits the PR commit list at the Review start, and flags commits the worktree does not have', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30));
  const attemptSha = commit(env, 'attempt.txt', 'add the widget');
  startReview(env, 'rev_1', 'att_1', at(40), git(env, ['rev-parse', 'HEAD']));
  const reviewSha = commit(env, 'review.txt', 'fix a rule break');
  const missingSha = 'e'.repeat(40);

  const listed = (oid: string, headline: string) => ({ oid, messageHeadline: headline, messageBody: '' });
  env.setPrs([
    {
      number: 7,
      url: 'https://github.com/acme/widgets/pull/7',
      state: 'OPEN',
      mergedAt: null,
      mergeCommit: null,
      commits: [listed(attemptSha, 'add the widget'), listed(reviewSha, 'fix a rule break')],
    },
  ]);
  committingSession(env, 'attempt-session', 2, attemptSha, 'add the widget').human(at(1), 'build it').write();
  committingSession(env, 'review-session', 45, reviewSha, 'fix a rule break').human(at(41), '/review 42').write();

  await env.runCli(['collect']);
  assert.deepEqual(snapshot(env, 'attempt.observed', 'attempt', 'att_1')['commits'], {
    harness: [attemptSha],
    hand: [],
    uncertain: false,
  });
  assert.deepEqual(snapshot(env, 'review.observed', 'review', 'rev_1')['commits'], {
    harness: [reviewSha],
    hand: [],
    uncertain: false,
  });

  // A commit GitHub lists that the worktree never fetched can't be placed on either side of the split.
  env.setPrs([
    {
      number: 7,
      url: 'https://github.com/acme/widgets/pull/7',
      state: 'OPEN',
      mergedAt: null,
      mergeCommit: null,
      commits: [listed(attemptSha, 'add the widget'), listed(missingSha, 'pushed from elsewhere')],
    },
  ]);
  await env.runCli(['collect']);
  const review = snapshot(env, 'review.observed', 'review', 'rev_1');
  assert.deepEqual((review['commits'] as { hand: string[] }).hand, [missingSha]);
  assert.equal((review['commits'] as { uncertain: boolean }).uncertain, true);
});

test('cph collect cannot split commits when the Review recorded no HEAD, so neither side is graded', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const base = git(env, ['rev-parse', 'HEAD']);
  start(env, 'att_1', at(0), { base: { branch: 'main', sha: base } });
  end(env, 'att_1', at(30));
  const sha = commit(env, 'a.txt', 'add the widget');
  startReview(env, 'rev_1', 'att_1', at(40), null);
  committingSession(env, 'attempt-session', 2, sha, 'add the widget').human(at(1), 'build it').write();
  new SessionFixture(env.claudeConfig, env.worktree, 'review-session').human(at(41), '/review 42').write();

  await env.runCli(['collect']);
  assert.equal((snapshot(env, 'attempt.observed', 'attempt', 'att_1')['commits'] as { uncertain: boolean }).uncertain, true);
  assert.equal((snapshot(env, 'review.observed', 'review', 'rev_1')['commits'] as { uncertain: boolean }).uncertain, true);
});

function reviewResultOf(env: TestEnv, review: string): unknown {
  return snapshot(env, 'review.observed', 'review', review)['reviewResult'];
}

test('cph collect reads the judgement calls applied from the line just before the summary line', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30));
  startReview(env, 'rev_1', 'att_1', at(40), git(env, ['rev-parse', 'HEAD']));

  new SessionFixture(env.claudeConfig, env.worktree, 'review-session')
    .human(at(41), '/review 42')
    .said(at(45), 'All done.\nJudgement calls applied: 2\nReview result: fixed 3, judgement calls 4\nPushed.')
    .write();

  await env.runCli(['collect']);
  assert.deepEqual(reviewResultOf(env, 'rev_1'), { fixed: 3, judgementCalls: 4, applied: 2, defects: null });
});

test('cph collect records applied as null when no applied line sits just before the summary line', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30));
  startReview(env, 'rev_1', 'att_1', at(40), git(env, ['rev-parse', 'HEAD']));

  new SessionFixture(env.claudeConfig, env.worktree, 'review-session')
    .human(at(41), '/review 42')
    .said(at(45), 'Judgement calls applied: 1\n\nReview result: fixed 3, judgement calls 2')
    .said(at(46), 'Done.\n  Review result: fixed 3, judgement calls 2  ')
    .write();

  await env.runCli(['collect']);
  assert.deepEqual(reviewResultOf(env, 'rev_1'), { fixed: 3, judgementCalls: 2, applied: null, defects: null });
});

async function collectedReviewResult(t: TestContext, ...said: string[]): Promise<unknown> {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30));
  startReview(env, 'rev_1', 'att_1', at(40), git(env, ['rev-parse', 'HEAD']));

  const session = new SessionFixture(env.claudeConfig, env.worktree, 'review-session').human(at(41), '/review 42');
  said.forEach((text, index) => session.said(at(45 + index), text));
  session.write();

  await env.runCli(['collect']);
  return reviewResultOf(env, 'rev_1');
}

test('cph collect reads the Defects fixed from the line just before the applied line', async (t) => {
  const result = await collectedReviewResult(
    t,
    'All done.\nDefects fixed: 2\nJudgement calls applied: 1\nReview result: fixed 3, judgement calls 4',
  );
  assert.deepEqual(result, { fixed: 3, judgementCalls: 4, applied: 1, defects: 2 });
});

test('cph collect records Defects as null when it would exceed the fixed count, keeping the rest', async (t) => {
  const result = await collectedReviewResult(
    t,
    'Defects fixed: 4\nJudgement calls applied: 1\nReview result: fixed 3, judgement calls 4',
  );
  assert.deepEqual(result, { fixed: 3, judgementCalls: 4, applied: 1, defects: null });
});

test('cph collect takes Defects from the same message as the earliest Review result', async (t) => {
  const result = await collectedReviewResult(
    t,
    'Judgement calls applied: 0\nReview result: fixed 3, judgement calls 0',
    'Defects fixed: 1\nJudgement calls applied: 0\nReview result: fixed 3, judgement calls 0',
  );
  assert.deepEqual(result, { fixed: 3, judgementCalls: 0, applied: 0, defects: null });
});

test('cph collect keeps the earliest Review result when the Review writes the line again', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30));
  startReview(env, 'rev_1', 'att_1', at(40), git(env, ['rev-parse', 'HEAD']));

  new SessionFixture(env.claudeConfig, env.worktree, 'review-session')
    .human(at(41), '/review 42')
    .said(at(45), 'Review result: fixed 1, judgement calls 5\nA draft I then revised.')
    .said(at(50), 'Judgement calls applied: 0\nReview result: fixed 15, judgement calls 0')
    .write();

  await env.runCli(['collect']);
  assert.deepEqual(reviewResultOf(env, 'rev_1'), { fixed: 1, judgementCalls: 5, applied: null, defects: null });
});

test('cph collect records no Review result when the transcript has no summary line', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30));
  startReview(env, 'rev_1', 'att_1', at(40), git(env, ['rev-parse', 'HEAD']));

  new SessionFixture(env.claudeConfig, env.worktree, 'review-session')
    .human(at(41), 'Review result: fixed 9, judgement calls 9')
    .said(at(45), 'I fixed some things. Review result: fixed many, judgement calls few')
    .said(at(46), 'The line reads "Review result: fixed <N>, judgement calls <M>" in the skill.')
    .write();

  await env.runCli(['collect']);
  assert.equal(reviewResultOf(env, 'rev_1'), null);
});

test('cph collect ignores summary lines outside the Review window and in subagents', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30));
  startReview(env, 'rev_1', 'att_1', at(40), git(env, ['rev-parse', 'HEAD']));

  const session = new SessionFixture(env.claudeConfig, env.worktree, 'review-session')
    .said(at(10), 'Review result: fixed 8, judgement calls 8')
    .human(at(41), '/review 42')
    .said(at(45), 'Review result: fixed 2, judgement calls 0');
  session.subagent('sub').said(at(46), 'Review result: fixed 7, judgement calls 7');
  session.write();

  await env.runCli(['collect']);
  assert.deepEqual(reviewResultOf(env, 'rev_1'), { fixed: 2, judgementCalls: 0, applied: null, defects: null });
});

test('cph collect reads the Review result from a dsh-tui Review too', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30));
  const DSH = { harness: 'dsh-tui', harnessVersion: '0.2.2', model: 'deepseek-flash', effort: 'high' };
  append(env, 'review.started', at(40), {
    review: 'rev_1',
    attempt: 'att_1',
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    worktree: env.worktree,
    branch: 'issue-42',
    head: git(env, ['rev-parse', 'HEAD']),
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: 'rev-pinned' },
    route: DSH,
    tier: 'flash-high',
    ladderVersion: 1,
    tags: [],
    override: false,
  });
  new DshSessionFixture(env.dshHome, env.worktree)
    .human(at(41), '/review 42')
    .assistant(at(45), {}, { text: 'Review result: fixed 0, judgement calls 3' })
    .write();

  await env.runCli(['collect']);
  assert.deepEqual(reviewResultOf(env, 'rev_1'), { fixed: 0, judgementCalls: 3, applied: null, defects: null });
});
