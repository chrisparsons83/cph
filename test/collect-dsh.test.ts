import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DshSessionFixture } from './helpers/dsh-session.js';
import { createTestEnv, type TestEnv } from './helpers/harness.js';

const FLASH = { harness: 'dsh-tui', harnessVersion: '0.20.1', model: 'deepseek-flash', effort: 'high' };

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
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: null, claudeConfigDir: null },
    route: FLASH,
    tier: 'flash-high',
    ladderVersion: 1,
    tags: [],
    prevAttempt: null,
    escalation: null,
    ...patch,
  });
}

function end(env: TestEnv, attempt: string, ts: string, reason: string | null = 'done'): void {
  append(env, 'attempt.ended', ts, { attempt, via: 'menu', reason, routeAgain: null, blame: null });
}

const T0 = Date.parse('2026-11-20T10:05:00.000Z');
function at(minutes: number): string {
  return new Date(T0 + minutes * 60 * 1000).toISOString();
}

function observed(env: TestEnv, attempt = 'att_1'): Record<string, unknown> {
  const snapshots = env.events().filter((event) => event['type'] === 'attempt.observed' && event['attempt'] === attempt);
  const latest = snapshots.at(-1);
  assert.ok(latest, `no attempt.observed for ${attempt}`);
  return latest;
}

test('cph collect reads top-level dsh sessions for the worktree and their parentSession subagents', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30), 'abandoned');
  start(env, 'att_2', at(60));

  const top = new DshSessionFixture(env.dshHome, env.worktree);
  top
    .selection(at(1), 'deepseek-flash', 'high')
    .human(at(1), 'build it')
    .assistant(at(2), { input: 10, output: 5 })
    .toolCall(at(2), 'bash', '{"command":"git commit -m work"}', 'commit 4f2a1b9 work\n');
  const topPath = top.write();

  const sub = new DshSessionFixture(env.dshHome, env.worktree, { parentSession: top.id });
  sub.selection(at(3), 'deepseek-flash', 'high').assistant(at(3), { input: 7, output: 2 });
  const subPath = sub.write();

  // An earlier session in the same project, before the Attempt started.
  new DshSessionFixture(env.dshHome, env.worktree)
    .human(at(-50), 'unrelated earlier work')
    .write();
  // Another project's session, which must not count.
  new DshSessionFixture(env.dshHome, `${env.worktree}-other`)
    .human(at(5), 'other project')
    .write();
  // Started after the next Attempt did, so it belongs to that Attempt.
  const afterPath = new DshSessionFixture(env.dshHome, env.worktree)
    .human(at(61), 'next Attempt work')
    .write();

  const result = await env.runCli(['collect', '--all']);
  assert.equal(result.code, 0, result.output);

  const snapshot = observed(env, 'att_1');
  assert.equal(snapshot['humanTurns'], 1);
  assert.equal(snapshot['followUpTurns'], 0);
  assert.equal(snapshot['startedAt'], at(1));
  assert.equal(snapshot['lastActivityAt'], at(3));

  const transcripts = snapshot['transcripts'] as Array<{
    path: string;
    sha256: string;
    copiedTo: string;
    subagent: boolean;
  }>;
  assert.deepEqual(
    transcripts.map((file) => [file.path, file.subagent]).sort(),
    [
      [topPath, false],
      [subPath, true],
    ].sort(),
  );

  const copy = transcripts.find((file) => file.path === topPath);
  assert.ok(copy);
  assert.equal(copy.copiedTo, `blobs/${copy.sha256}.zst`);
  const content = env.readBlob(copy.sha256);
  assert.match(content, /git commit -m work/, 'the whole session is copied, so commit matching can read it');
  assert.match(content, /"type":"session"/);

  const next = observed(env, 'att_2');
  assert.equal(next['humanTurns'], 1);
  assert.deepEqual(
    (next['transcripts'] as Array<{ path: string }>).map((file) => file.path),
    [afterPath],
  );
});

test('cph collect counts dsh Follow-up turns from top-level human user messages, minus the first', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));

  const top = new DshSessionFixture(env.dshHome, env.worktree);
  top
    .selection(at(1), 'deepseek-flash', 'high')
    .command(at(1), 'implement')
    .human(at(1), '/implement 42')
    // dsh attaches the system prompt and skill text as non-human user messages.
    .human(at(1), 'You are an AI agent', 'agent-instructions')
    .assistant(at(2), { output: 1 })
    .human(at(3), 'the button should be blue')
    .human(at(4), 'and add a test');
  const topPath = top.write();

  const sub = new DshSessionFixture(env.dshHome, env.worktree, { parentSession: top.id });
  sub.human(at(5), 'subagent prompt').assistant(at(5), { output: 1 });
  const subPath = sub.write();

  await env.runCli(['collect']);
  const snapshot = observed(env);

  assert.equal(snapshot['humanTurns'], 3);
  assert.equal(snapshot['commandTurns'], 1);
  assert.equal(snapshot['followUpTurns'], 2);
  assert.deepEqual(
    (snapshot['transcripts'] as Array<{ path: string }>).map((file) => file.path),
    [topPath, subPath],
  );
});

test('cph collect copies a dsh top-level session whose only in-window activity is a subagent', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));

  const top = new DshSessionFixture(env.dshHome, env.worktree);
  top.human(at(-20), 'before this Attempt');
  const topPath = top.write();

  const sub = new DshSessionFixture(env.dshHome, env.worktree, { parentSession: top.id });
  sub.human(at(5), 'subagent work').assistant(at(5), { output: 2 });
  const subPath = sub.write();

  await env.runCli(['collect']);
  const snapshot = observed(env);
  assert.equal(snapshot['humanTurns'], 0);
  assert.equal(snapshot['lastActivityAt'], at(5));
  assert.deepEqual(
    (snapshot['transcripts'] as Array<{ path: string; subagent: boolean }>)
      .map((file) => [file.path, file.subagent])
      .sort(),
    [
      [topPath, false],
      [subPath, true],
    ].sort(),
  );
});

test('cph collect buckets dsh tokens by hour and model from assistant usage', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));

  const top = new DshSessionFixture(env.dshHome, env.worktree);
  top
    .selection(at(1), 'deepseek-flash', 'high')
    .human(at(1), 'build it')
    .assistant(at(2), { input: 3, cacheRead: 1000, cacheWrite: 200, output: 50 })
    .assistant(at(20), { input: 2, cacheRead: 500, output: 10 })
    // 11:05, the next hour.
    .assistant(at(60), { input: 1, output: 7 });
  top.write();

  const sub = new DshSessionFixture(env.dshHome, env.worktree, { parentSession: top.id });
  sub.selection(at(30), 'deepseek-pro', 'high').assistant(at(30), { input: 9, output: 4 });
  sub.write();

  await env.runCli(['collect']);
  const snapshot = observed(env);

  assert.deepEqual(snapshot['tokens'], [
    { hour: '2026-11-20T10:00:00Z', model: 'deepseek-flash', inputMiss: 5, inputHit: 1500, cacheWrite: 200, output: 60 },
    { hour: '2026-11-20T10:00:00Z', model: 'deepseek-pro', inputMiss: 9, inputHit: 0, cacheWrite: 0, output: 4 },
    { hour: '2026-11-20T11:00:00Z', model: 'deepseek-flash', inputMiss: 1, inputHit: 0, cacheWrite: 0, output: 7 },
  ]);
  assert.equal(snapshot['notionalCostUSD'], 0);
});

test('cph collect records dsh Route drift from model/selection and request/header changes, once each', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));

  const top = new DshSessionFixture(env.dshHome, env.worktree);
  top
    .selection(at(1), 'deepseek-flash', 'high')
    .human(at(1), 'build it')
    .assistant(at(2), { output: 1 })
    // The same change reaches the log as a changed request header and then a selection.
    .requestHeader(at(4), 'change', 'deepseek-pro', 'low')
    .selection(at(5), 'deepseek-pro', 'low')
    .assistant(at(5), { output: 1 })
    .selection(at(6), 'deepseek-pro', 'max')
    .assistant(at(6), { output: 1 });
  top.write();

  // A subagent runs its own model by design, so it is not drift.
  const sub = new DshSessionFixture(env.dshHome, env.worktree, { parentSession: top.id });
  sub.selection(at(4), 'deepseek-reasoner', 'max').assistant(at(4), { output: 1 });
  sub.write();

  await env.runCli(['collect']);
  assert.deepEqual(observed(env)['routeDrift'], [
    { at: at(4), field: 'model', from: 'deepseek-flash', to: 'deepseek-pro' },
    { at: at(4), field: 'effort', from: 'high', to: 'low' },
    { at: at(6), field: 'effort', from: 'low', to: 'max' },
  ]);
});

test('cph collect writes nothing again when a dsh snapshot is unchanged', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));

  new DshSessionFixture(env.dshHome, env.worktree)
    .selection(at(1), 'deepseek-flash', 'high')
    .human(at(1), 'build it')
    .assistant(at(2), { input: 3, output: 5 })
    .write();

  const observedCount = (): number =>
    env.events().filter((event) => event['type'] === 'attempt.observed' && event['attempt'] === 'att_1').length;

  await env.runCli(['collect']);
  assert.equal(observedCount(), 1);
  await env.runCli(['collect']);
  assert.equal(observedCount(), 1);
});

test('cph collect charges dsh usage to the model on the assistant message when its selection is before the window', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));

  const session = new DshSessionFixture(env.dshHome, env.worktree);
  session
    // The session began before this Attempt, so its selection is outside the window.
    .selection(at(-10), 'deepseek-pro', 'high')
    .assistant(at(2), { input: 4, output: 6 })
    .write();

  await env.runCli(['collect']);
  assert.deepEqual(observed(env)['tokens'], [
    { hour: '2026-11-20T10:00:00Z', model: 'deepseek-pro', inputMiss: 4, inputHit: 0, cacheWrite: 0, output: 6 },
  ]);
});

test('cph collect carries dsh Route drift across top-level sessions instead of resetting it', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));

  // `/clear` or a second process starts a new log, not a new Route.
  new DshSessionFixture(env.dshHome, env.worktree)
    .selection(at(1), 'deepseek-flash', 'high')
    .human(at(1), 'build it')
    .assistant(at(2), { output: 1 })
    .selection(at(3), 'deepseek-pro', 'low')
    .assistant(at(3), { output: 1 })
    .write();

  new DshSessionFixture(env.dshHome, env.worktree)
    .selection(at(5), 'deepseek-flash', 'high')
    .assistant(at(5), { output: 1 })
    .write();

  await env.runCli(['collect']);
  assert.deepEqual(observed(env)['routeDrift'], [
    { at: at(3), field: 'model', from: 'deepseek-flash', to: 'deepseek-pro' },
    { at: at(3), field: 'effort', from: 'high', to: 'low' },
    { at: at(5), field: 'model', from: 'deepseek-pro', to: 'deepseek-flash' },
    { at: at(5), field: 'effort', from: 'low', to: 'high' },
  ]);
});
