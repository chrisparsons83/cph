import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { createTestEnv, type TestEnv } from './helpers/harness.js';

const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };
const T0 = Date.parse('2026-11-20T10:05:00.000Z');
const RESET_5H = '2026-11-20T14:00:00.000Z';
const RESET_7D = '2026-11-25T00:00:00.000Z';

function at(minutes: number): string {
  return new Date(T0 + minutes * 60 * 1000).toISOString();
}

let seq = 0;
function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_${seq}`, ts, type, ...body });
}

function start(env: TestEnv, attempt: string, ts: string, route: Record<string, unknown> = SONNET): void {
  append(env, 'attempt.started', ts, {
    attempt,
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    phase: 'build',
    worktree: env.worktree,
    branch: 'issue-42',
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: 'pinned' },
    route,
    tier: 'sonnet-high',
    ladderVersion: 1,
    tags: [],
    prevAttempt: null,
    escalation: null,
  });
}

function sample(
  env: TestEnv,
  minutes: number,
  session: string,
  fiveHour: number | null,
  sevenDay: number | null,
  resets: { fiveHour?: string; sevenDay?: string } = {},
): void {
  env.appendQuotaSample({
    at: at(minutes),
    session,
    fiveHour: fiveHour === null ? null : [fiveHour, resets.fiveHour ?? RESET_5H],
    sevenDay: sevenDay === null ? null : [sevenDay, resets.sevenDay ?? RESET_7D],
  });
}

function quota(env: TestEnv, attempt = 'att_1'): Record<string, any> {
  const latest = env
    .events()
    .filter((event) => event['type'] === 'attempt.observed' && event['attempt'] === attempt)
    .at(-1);
  assert.ok(latest, `no attempt.observed for ${attempt}`);
  return latest['quota'] as Record<string, any>;
}

test('the snapshot holds start and end quota for both windows, and the other sessions that overlapped', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  const session = new SessionFixture(env.claudeConfig, env.worktree);
  session
    .human(at(1), '/implement 42')
    .assistant(at(2), 'claude-sonnet-5-5', 'high', { output: 1 })
    .assistant(at(8), 'claude-sonnet-5-5', 'high', { output: 1 })
    .write();

  sample(env, -5, 'sess-before', 10, 30); // already over when the Attempt started: its starting point
  sample(env, 3, session.sessionId, 12, 31);
  sample(env, 5, 'sess-other', 15, 32); // another session spending the same quota
  sample(env, 8, session.sessionId, 20, 33);
  sample(env, 30, 'sess-late', 50, 40); // after the Attempt's last activity

  const result = await env.runCli(['collect']);
  assert.equal(result.code, 0, result.output);

  assert.deepEqual(quota(env), {
    fiveHour: { startPct: 10, endPct: 20, resetsAt: RESET_5H, rolledOver: false },
    sevenDay: { startPct: 30, endPct: 33, resetsAt: RESET_7D, rolledOver: false },
    overlappingSessions: ['sess-other'],
    rateLimitHits: [],
  });
});

test('the starting point is the first sample in the window when none came before the Attempt', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  new SessionFixture(env.claudeConfig, env.worktree).human(at(1), 'go').assistant(at(6), 'claude-sonnet-5-5', 'high', { output: 1 }).write();
  sample(env, 2, 'sess-x', 5, 6);
  sample(env, 6, 'sess-x', 9, 7);

  await env.runCli(['collect']);

  const snapshot = quota(env);
  assert.deepEqual(snapshot.fiveHour, { startPct: 5, endPct: 9, resetsAt: RESET_5H, rolledOver: false });
  assert.deepEqual(snapshot.sevenDay, { startPct: 6, endPct: 7, resetsAt: RESET_7D, rolledOver: false });
});

test('a sample from before the Attempt whose window had already reset is not its starting point', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  new SessionFixture(env.claudeConfig, env.worktree).human(at(1), 'go').assistant(at(6), 'claude-sonnet-5-5', 'high', { output: 1 }).write();
  sample(env, -600, 'sess-x', 80, 30, { fiveHour: '2026-11-20T04:00:00.000Z' }); // its 5h window ended before the Attempt
  sample(env, 2, 'sess-x', 5, 31);
  sample(env, 6, 'sess-x', 9, 32);

  await env.runCli(['collect']);

  const snapshot = quota(env);
  assert.deepEqual(snapshot.fiveHour, { startPct: 5, endPct: 9, resetsAt: RESET_5H, rolledOver: false });
  assert.deepEqual(snapshot.sevenDay, { startPct: 30, endPct: 32, resetsAt: RESET_7D, rolledOver: false });
});

test('a window that reset during the Attempt is marked, since its percentages no longer subtract', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  new SessionFixture(env.claudeConfig, env.worktree).human(at(1), 'go').assistant(at(8), 'claude-sonnet-5-5', 'high', { output: 1 }).write();
  sample(env, -1, 'sess-x', 95, 40);
  sample(env, 8, 'sess-x', 3, 41, { fiveHour: '2026-11-20T19:00:00.000Z' });

  await env.runCli(['collect']);

  const snapshot = quota(env);
  assert.deepEqual(snapshot.fiveHour, { startPct: 95, endPct: 3, resetsAt: '2026-11-20T19:00:00.000Z', rolledOver: true });
  assert.equal(snapshot.sevenDay.rolledOver, false);
});

test('with no quota samples the windows are null and nothing is guessed', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  new SessionFixture(env.claudeConfig, env.worktree).human(at(1), 'go').write();

  await env.runCli(['collect']);

  assert.deepEqual(quota(env), { fiveHour: null, sevenDay: null, overlappingSessions: [], rateLimitHits: [] });
});

test('rate limit hits come from the transcript, with the window the message names', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(1), 'go')
    .rateLimited(at(5), "You've hit your session limit · resets 2pm")
    .rateLimited(at(40), "You've hit your weekly limit · resets Mon 9am")
    .syntheticError(at(41)) // an ordinary API error is not a rate limit
    .write();
  // Samples near 100% are only a fallback: the transcript already answered.
  sample(env, 6, 'sess-x', 100, 50);

  await env.runCli(['collect']);

  assert.deepEqual(quota(env).rateLimitHits, [
    { at: at(5), window: 'fiveHour', source: 'transcript' },
    { at: at(40), window: 'sevenDay', source: 'transcript' },
  ]);
});

test('with no hit in the transcript, a sample near 100% stands in for one, once per window reset', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  new SessionFixture(env.claudeConfig, env.worktree).human(at(1), 'go').assistant(at(9), 'claude-sonnet-5-5', 'high', { output: 1 }).write();
  sample(env, 3, 'sess-x', 99, 60);
  sample(env, 4, 'sess-x', 100, 60);
  sample(env, 9, 'sess-x', 100, 98);

  await env.runCli(['collect']);

  assert.deepEqual(quota(env).rateLimitHits, [{ at: at(3), window: 'fiveHour', source: 'samples' }]);
});

test('a dsh Attempt has no Claude quota to observe', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const flash = { harness: 'dsh-tui', harnessVersion: '0.20.1', model: 'deepseek-flash', effort: 'high' };
  start(env, 'att_1', at(0), flash);
  sample(env, 3, 'sess-x', 50, 50);

  await env.runCli(['collect']);

  assert.equal(quota(env), null);
});

test('a Review holds the Claude quota over its own window', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  append(env, 'attempt.ended', at(10), { attempt: 'att_1', via: 'menu', reason: 'done', routeAgain: null, blame: null });
  append(env, 'review.started', at(20), {
    review: 'rev_1',
    attempt: 'att_1',
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    worktree: env.worktree,
    branch: 'issue-42',
    head: null,
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: 'rev-pinned', claudeConfigDir: env.claudeConfig },
    route: SONNET,
    tier: 'sonnet-high',
    ladderVersion: 1,
    tags: [],
    override: false,
  });
  const session = new SessionFixture(env.claudeConfig, env.worktree, 'review-session');
  session.human(at(21), '/review 42').assistant(at(28), 'claude-sonnet-5-5', 'high', { output: 1 }).write();
  sample(env, 15, 'sess-x', 10, 30); // before the Review: its starting point
  sample(env, 28, session.sessionId, 14, 32);

  const result = await env.runCli(['collect']);
  assert.equal(result.code, 0, result.output);

  const review = env.events().filter((event) => event['type'] === 'review.observed' && event['review'] === 'rev_1').at(-1);
  assert.ok(review, 'no review.observed for rev_1');
  assert.deepEqual((review['quota'] as Record<string, any>).sevenDay, { startPct: 30, endPct: 32, resetsAt: RESET_7D, rolledOver: false });
});
