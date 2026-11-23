import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { createTestEnv, type TestEnv } from './helpers/harness.js';

const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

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

function end(env: TestEnv, attempt: string, ts: string, reason: string | null = 'done'): void {
  append(env, 'attempt.ended', ts, { attempt, via: 'menu', reason, routeAgain: null, blame: null });
}

/** Times relative to a fixed start, so fixtures read like a session's timeline. */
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

test('cph collect counts human turns, command turns and Follow-up turns from the transcript', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));

  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(1), 'https://github.com/acme/widgets/issues/42')
    .assistant(at(2), 'claude-sonnet-5-5', 'high', { input: 10, output: 5 })
    .toolResult(at(3), 'toolu_1', 'ok')
    .skill(at(4), 'tdd')
    .localCommand(at(5), 'context', 'ctx')
    .human(at(6), 'the button should be blue')
    .human(at(7), 'and add a test')
    .write();

  const result = await env.runCli(['collect']);
  assert.equal(result.code, 0, result.output);

  const snapshot = observed(env);
  assert.equal(snapshot['humanTurns'], 4);
  assert.equal(snapshot['commandTurns'], 1);
  assert.equal(snapshot['followUpTurns'], 2);
  assert.equal(snapshot['startedAt'], at(1));
  assert.equal(snapshot['lastActivityAt'], at(7));
});

test('cph collect reads every session and subagent file in the window, up to the next Attempt on the same path', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  end(env, 'att_1', at(30), 'abandoned');
  start(env, 'att_2', at(60));

  // An earlier session in the same folder, before the Attempt started.
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(-50), 'unrelated earlier work')
    .human(at(-40), 'more of it')
    .write();

  const first = new SessionFixture(env.claudeConfig, env.worktree);
  first.human(at(1), 'build it').assistant(at(2), 'claude-sonnet-5-5', 'high', { output: 1 });
  first.subagent('a1').assistant(at(3), 'claude-haiku-5-5', 'high', { output: 1 });
  const firstPath = first.write();

  // `/clear` starts a new session file; the second half of it belongs to the next Attempt.
  const second = new SessionFixture(env.claudeConfig, env.worktree);
  second.human(at(10), 'one more thing').human(at(61), 'next Attempt work').human(at(62), 'and more');
  const secondPath = second.write();

  const result = await env.runCli(['collect', '--all']);
  assert.equal(result.code, 0, result.output);

  const snapshot = observed(env, 'att_1');
  assert.equal(snapshot['humanTurns'], 2);
  assert.equal(snapshot['followUpTurns'], 1);
  assert.equal(snapshot['lastActivityAt'], at(10));
  const transcripts = snapshot['transcripts'] as Array<{ path: string; subagent: boolean }>;
  assert.deepEqual(
    transcripts.map((file) => [file.path, file.subagent]).sort(),
    [
      [firstPath, false],
      [firstPath.replace(/\.jsonl$/, '/subagents/agent-a1.jsonl'), true],
      [secondPath, false],
    ].sort(),
  );

  const next = observed(env, 'att_2');
  assert.equal(next['humanTurns'], 2);
});

test('cph collect buckets tokens by hour and model, counting each message.id once, and sums notional cost', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));

  const session = new SessionFixture(env.claudeConfig, env.worktree);
  session
    .human(at(1), 'build it')
    // Three content blocks of one response: its usage counts once.
    .assistant(at(2), 'claude-sonnet-5-5', 'high', { input: 3, cacheRead: 1000, cacheWrite: 200, output: 50 }, { blocks: 3 })
    .assistant(at(20), 'claude-sonnet-5-5', 'high', { input: 2, cacheRead: 500, output: 10 })
    .syntheticError(at(21))
    // 11:05, the next hour.
    .assistant(at(60), 'claude-sonnet-5-5', 'high', { input: 1, output: 7 })
    .costState(0.42);
  session.subagent('a1').assistant(at(30), 'claude-haiku-5-5', 'high', { input: 9, output: 4 });
  const path = session.write();

  // A second session from `/clear` adds its own running total.
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(70), 'carry on')
    .assistant(at(71), 'claude-sonnet-5-5', 'high', { output: 1 })
    .costState(0.08)
    .write();

  const result = await env.runCli(['collect']);
  assert.equal(result.code, 0, result.output);
  const snapshot = observed(env);

  assert.deepEqual(snapshot['tokens'], [
    { hour: '2026-11-20T10:00:00Z', model: 'claude-haiku-5-5', inputMiss: 9, inputHit: 0, cacheWrite: 0, output: 4 },
    { hour: '2026-11-20T10:00:00Z', model: 'claude-sonnet-5-5', inputMiss: 5, inputHit: 1500, cacheWrite: 200, output: 60 },
    { hour: '2026-11-20T11:00:00Z', model: 'claude-sonnet-5-5', inputMiss: 1, inputHit: 0, cacheWrite: 0, output: 8 },
  ]);
  assert.equal(snapshot['notionalCostUSD'], 0.5);
  assert.deepEqual(snapshot['routeDrift'], []);

  const copy = (snapshot['transcripts'] as Array<{ path: string; sha256: string; copiedTo: string }>).find(
    (file) => file.path === path,
  );
  assert.ok(copy);
  assert.equal(copy.copiedTo, `blobs/${copy.sha256}.zst`);
  assert.equal(env.readBlob(copy.sha256), readFileSync(path, 'utf8'));
});

test('cph collect records Route drift when the model or effort changes from the pinned Route', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));

  const session = new SessionFixture(env.claudeConfig, env.worktree);
  session
    .human(at(1), 'build it')
    .assistant(at(2), 'claude-sonnet-5-5', 'high', { output: 1 })
    .localCommand(at(3), 'model', 'Set model to claude-opus-5-5')
    .assistant(at(4), 'claude-opus-5-5', 'high', { output: 1 })
    .assistant(at(5), 'claude-opus-5-5', 'high', { output: 1 })
    .localCommand(at(6), 'effort', 'Set effort to low')
    .assistant(at(7), 'claude-opus-5-5', 'low', { output: 1 });
  // A subagent on another model is not drift.
  session.subagent('a1').assistant(at(4), 'claude-haiku-5-5', 'high', { output: 1 });
  session.write();

  await env.runCli(['collect']);
  assert.deepEqual(observed(env)['routeDrift'], [
    { at: at(4), field: 'model', from: 'claude-sonnet-5-5', to: 'claude-opus-5-5' },
    { at: at(7), field: 'effort', from: 'high', to: 'low' },
  ]);
});

test('cph collect skips Settled Attempts unless --all, and writes nothing when a snapshot is unchanged', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_settled', at(0), { worktree: `${env.worktree}-old` });
  end(env, 'att_settled', at(5), 'escalated');
  start(env, 'att_done', at(10));
  end(env, 'att_done', at(20));

  await env.runCli(['collect']);
  const observedFor = (attempt: string): number =>
    env.events().filter((event) => event['type'] === 'attempt.observed' && event['attempt'] === attempt).length;
  assert.equal(observedFor('att_settled'), 0);
  assert.equal(observedFor('att_done'), 1);

  await env.runCli(['collect']);
  assert.equal(observedFor('att_done'), 1, 'an unchanged snapshot is not written again');

  await env.runCli(['collect', '--all']);
  assert.equal(observedFor('att_settled'), 1);
});

test('cph collect lists Attempts that have not ended and have had no activity for 3 days', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

  start(env, 'att_quiet', ago(5 * DAY));
  new SessionFixture(env.claudeConfig, env.worktree).human(ago(4 * DAY), 'build it').write();
  start(env, 'att_busy', ago(5 * DAY), { worktree: `${env.worktree}-busy` });
  new SessionFixture(env.claudeConfig, `${env.worktree}-busy`).human(ago(HOUR), 'still going').write();
  start(env, 'att_marked', ago(5 * DAY), { worktree: `${env.worktree}-marked` });
  append(env, 'attempt.annotated', ago(HOUR), { attempt: 'att_marked', endReason: 'abandoned' });

  const result = await env.runCli(['collect']);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /att_quiet .*acme\/widgets#42/);
  assert.match(result.output, /cph mark att_quiet --reason/);
  assert.doesNotMatch(result.output, /att_busy/);
  assert.doesNotMatch(result.output, /att_marked/);
});

test('the wrapper collects the Attempt right after the end menu, from the Claude config dir it launched with', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const soon = (seconds: number): string => new Date(Date.now() + seconds * 1000).toISOString();

  // The transcript the Harness will have written by the time it exits.
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(soon(60), 'https://github.com/acme/widgets/issues/42')
    .human(soon(61), 'also handle the empty case')
    .write();

  const result = await env.runWrapper({ args: ['--prefill', 'https://github.com/acme/widgets/issues/42'] });
  assert.equal(result.code, 0, result.output);

  const types = env.events().map((event) => event['type']);
  assert.deepEqual(types, ['attempt.started', 'attempt.ended', 'attempt.observed']);
  const started = env.events()[0]!;
  assert.equal((started['launch'] as { claudeConfigDir?: string }).claudeConfigDir, env.claudeConfig);
  const snapshot = observed(env, String(started['attempt']));
  assert.equal(snapshot['humanTurns'], 2);
  assert.equal(snapshot['followUpTurns'], 1);

  // `cph collect` run later finds nothing new for a done Attempt with an unchanged transcript.
  await env.runCli(['collect']);
  assert.equal(env.events().length, 3);
});
