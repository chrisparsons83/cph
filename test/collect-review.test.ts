import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { DshSessionFixture } from './helpers/dsh-session.js';
import { createTestEnv, type TestEnv } from './helpers/harness.js';
import { project } from '../src/projection.js';
import type { StoredEvent } from '../src/store.js';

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
  assert.equal((review['collector'] as { version: number }).version, 8);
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

test('cph collect splits the PR commit list at the Review start, without needing its commits in the worktree', async (t) => {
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

  // A commit GitHub lists after the Review's head is the Review's side, though the worktree never fetched it.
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
  assert.deepEqual(snapshot(env, 'review.observed', 'review', 'rev_1')['commits'], {
    harness: [],
    hand: [missingSha],
    uncertain: false,
  });
});

test('cph collect flags a split it cannot place when no earlier one was certain', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30));
  startReview(env, 'rev_1', 'att_1', at(40), git(env, ['rev-parse', 'HEAD']));
  new SessionFixture(env.claudeConfig, env.worktree, 'review-session').human(at(41), '/review 42').write();

  // Neither the Review's head in the list, nor the listed commit in the worktree.
  const missingSha = 'e'.repeat(40);
  setPrCommits(env, [[missingSha, 'pushed from elsewhere']]);
  await env.runCli(['collect']);

  assert.deepEqual(snapshot(env, 'review.observed', 'review', 'rev_1')['commits'], {
    harness: [],
    hand: [missingSha],
    uncertain: true,
  });
});

/** Sets the stub PR #7 to list these commits, oldest first as GitHub does. */
function setPrCommits(env: TestEnv, commits: ReadonlyArray<[oid: string, subject: string, date?: string]>): void {
  env.setPrs([
    {
      number: 7,
      url: 'https://github.com/acme/widgets/pull/7',
      state: 'OPEN',
      mergedAt: null,
      mergeCommit: null,
      commits: commits.map(([oid, messageHeadline, committedDate = '2026-11-20T09:00:00Z']) => ({
        oid,
        messageHeadline,
        messageBody: '',
        committedDate,
      })),
    },
  ]);
}

/** An Attempt and its Review with one commit each, both collected while the worktree was there. */
async function reviewedAttempt(env: TestEnv): Promise<{ head: string; attemptSha: string; reviewSha: string }> {
  start(env, 'att_1', at(0), { base: { branch: 'main', sha: git(env, ['rev-parse', 'HEAD']) } });
  end(env, 'att_1', at(30));
  const attemptSha = commit(env, 'attempt.txt', 'add the widget');
  const head = git(env, ['rev-parse', 'HEAD']);
  startReview(env, 'rev_1', 'att_1', at(40), head);
  const reviewSha = commit(env, 'review.txt', 'fix a rule break');
  committingSession(env, 'attempt-session', 2, attemptSha, 'add the widget').human(at(1), 'build it').write();
  committingSession(env, 'review-session', 45, reviewSha, 'fix a rule break').human(at(41), '/review 42').write();
  setPrCommits(env, [
    [attemptSha, 'add the widget'],
    [reviewSha, 'fix a rule break'],
  ]);
  return { head, attemptSha, reviewSha };
}

/** `cph collect --all` once the worktree has been removed. */
async function collectWithoutWorktree(env: TestEnv): Promise<void> {
  rmSync(env.worktree, { recursive: true, force: true });
  const result = await env.runCli(['collect', '--all'], { cwd: env.root });
  assert.equal(result.code, 0, result.output);
}

const commitsOf = (env: TestEnv, id: 'att_1' | 'rev_1'): unknown =>
  id === 'att_1'
    ? snapshot(env, 'attempt.observed', 'attempt', id)['commits']
    : snapshot(env, 'review.observed', 'review', id)['commits'];

test('cph collect splits the PR commit list by position once the worktree is gone', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const { attemptSha, reviewSha } = await reviewedAttempt(env);

  await collectWithoutWorktree(env);

  assert.deepEqual(commitsOf(env, 'att_1'), { harness: [attemptSha], hand: [], uncertain: false });
  assert.deepEqual(commitsOf(env, 'rev_1'), { harness: [reviewSha], hand: [], uncertain: false });
});

/** A snapshot whose split is a guess, as a sweep by an earlier collector left once the worktree was gone. */
function recordUncertainSnapshots(env: TestEnv, shas: string[]): void {
  const commits = { harness: [], hand: shas, uncertain: true };
  // Dated after any snapshot the test's own sweeps write, so it is the newest one.
  const later = '2099-01-01T00:00:00.000Z';
  append(env, 'attempt.observed', later, { attempt: 'att_1', transcripts: [], commits: { ...commits, hand: [] }, pr: null });
  append(env, 'review.observed', later, { review: 'rev_1', transcripts: [], commits });
}

for (const [how, leave] of [
  ['GitHub lists no commits', (env: TestEnv) => env.setPrs([])],
  ['the PR’s commit list no longer holds the Review’s head', (env: TestEnv) => setPrCommits(env, [['e'.repeat(40), 'rewritten']])],
] as const) {
  test(`cph collect keeps the last certain split when the worktree is gone and ${how}`, async (t) => {
    const env = createTestEnv();
    t.after(() => env.cleanup());
    const { attemptSha, reviewSha } = await reviewedAttempt(env);
    await env.runCli(['collect']);
    recordUncertainSnapshots(env, [attemptSha, reviewSha]);
    leave(env);

    await collectWithoutWorktree(env);

    assert.deepEqual(commitsOf(env, 'att_1'), { harness: [attemptSha], hand: [], uncertain: false });
    assert.deepEqual(commitsOf(env, 'rev_1'), { harness: [reviewSha], hand: [], uncertain: false });
  });
}

test('cph collect classifies a kept split again where it still has the commit’s date and message', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const { reviewSha } = await reviewedAttempt(env);
  // An earlier collector called the Review's commit a Hand commit, and one the PR no longer lists too.
  const goneSha = 'd'.repeat(40);
  const commits = { harness: [], hand: [reviewSha, goneSha], uncertain: false };
  append(env, 'review.observed', at(100), { review: 'rev_1', transcripts: [], commits });
  setPrCommits(env, [[reviewSha, 'fix a rule break']]);

  await collectWithoutWorktree(env);

  assert.deepEqual(commitsOf(env, 'rev_1'), { harness: [reviewSha], hand: [goneSha], uncertain: false });
});

test('cph collect does not turn a kept split uncertain by classifying it again', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30));
  startReview(env, 'rev_1', 'att_1', at(40), git(env, ['rev-parse', 'HEAD']));
  new SessionFixture(env.claudeConfig, env.worktree, 'review-session')
    .human(at(41), '/review 42')
    .toolCall(at(45), 'toolu_1', 'Bash', { command: 'git commit -qm "fix a rule break"' })
    .toolResult(at(46), 'toolu_1', '')
    .write();
  // Dated outside the call, so only the subject in its command matches: a guess.
  const reviewSha = 'a'.repeat(40);
  setPrCommits(env, [[reviewSha, 'fix a rule break']]);
  const commits = { harness: [], hand: [reviewSha], uncertain: false };
  append(env, 'review.observed', at(100), { review: 'rev_1', transcripts: [], commits });

  await collectWithoutWorktree(env);

  assert.deepEqual(commitsOf(env, 'rev_1'), commits);
});

test('cph collect keeps a certain split over the empty one an earlier collector recorded when it could list nothing', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const { attemptSha, reviewSha } = await reviewedAttempt(env);
  await env.runCli(['collect']);
  const commits = { harness: [], hand: [], uncertain: false };
  const later = '2099-01-01T00:00:00.000Z';
  const collector = { version: 6, sources: ['claude-code'] };
  append(env, 'attempt.observed', later, { attempt: 'att_1', collector, transcripts: [], commits, pr: null });
  append(env, 'review.observed', later, { review: 'rev_1', collector, transcripts: [], commits });
  env.setPrs([]);

  await collectWithoutWorktree(env);

  assert.deepEqual(commitsOf(env, 'att_1'), { harness: [attemptSha], hand: [], uncertain: false });
  assert.deepEqual(commitsOf(env, 'rev_1'), { harness: [reviewSha], hand: [], uncertain: false });
});

test('cph collect grades a Review clean when its Harness committed quietly, dated by the PR’s commit list', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30));
  const head = git(env, ['rev-parse', 'HEAD']);
  startReview(env, 'rev_1', 'att_1', at(40), head);
  endReview(env, 'rev_1', at(60));
  new SessionFixture(env.claudeConfig, env.worktree, 'review-session')
    .human(at(41), '/review 42')
    .toolCall(at(45), 'toolu_1', 'Bash', { command: 'git commit -qm "$(cat /tmp/message)"' })
    .toolResult(at(46), 'toolu_1', '')
    .prLink(at(50), 7, 'https://github.com/acme/widgets/pull/7', 'acme/widgets')
    .write();
  // The PR lists a commit the worktree never fetched, so only its list can say when it was made.
  const reviewSha = 'a'.repeat(40);
  setPrCommits(env, [
    [head, 'add the widget', at(20)],
    [reviewSha, 'Apply review judgement calls', at(45)],
  ]);

  await env.runCli(['collect']);

  assert.deepEqual(snapshot(env, 'review.observed', 'review', 'rev_1')['commits'], {
    harness: [reviewSha],
    hand: [],
    uncertain: false,
  });
  assert.equal(project(env.events() as StoredEvent[]).reviews[0]?.grade, 'clean');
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
