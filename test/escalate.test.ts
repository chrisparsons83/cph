import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTestEnv, type TestEnv } from './helpers/harness.js';

interface Event {
  type: string;
  attempt?: string;
  [field: string]: unknown;
}

/** Seeds an in-flight implement Attempt on issue 42 in the test worktree, on the given Tier. */
function seedStarted(env: TestEnv, attempt: string, tier: string | null, extra: Record<string, unknown> = {}): void {
  env.appendEvent({
    v: 1,
    id: `evt_${attempt}`,
    ts: '2026-11-22T09:30:00Z',
    type: 'attempt.started',
    attempt,
    phase: 'build',
    kind: 'implement',
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    worktree: env.worktree,
    tier,
    route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high', harnessVersion: null },
    ...extra,
  });
}

function eventsOf(env: TestEnv): Event[] {
  return (env.events() as Event[]).filter((event) => event.type !== 'attempt.observed');
}

test('cph escalate ends the Attempt as escalated and starts the next Tier with the same kind and note', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', 'haiku-high');

  const result = await env.runCli(['escalate', '--note', 'tests fail on the widget edge case']);
  assert.equal(result.code, 0, result.output);

  const [started, ended, ...rest] = eventsOf(env);
  assert.equal(rest.length, 0);
  assert.equal(started?.type, 'attempt.started');
  assert.equal(ended?.type, 'attempt.ended');
  assert.equal(ended?.attempt, 'att_one');
  assert.equal(ended?.['reason'], 'escalated');
  assert.equal(ended?.['via'], 'cph escalate');

  const [launch] = env.readPendingLaunches();
  assert.ok(launch, 'a pending launch for the next Tier was written');
  assert.equal(launch['kind'], 'implement');
  assert.equal(launch['tier'], 'sonnet-high');
  assert.equal(launch['prevAttempt'], 'att_one');
  assert.deepEqual(launch['escalation'], { fromTier: 'haiku-high', toTier: 'sonnet-high' });
  assert.match(String(launch['prompt']), /^\/implement 42/);
  assert.match(String(launch['prompt']), /tests fail on the widget edge case/);

  const create = env.logs('orca-ide').find((call) => call.argv[0] === 'worktree' && call.argv[1] === 'create');
  assert.ok(create);
  assert.equal(create.argv[create.argv.indexOf('--name') + 1], 'implement-42');
  assert.match(create.argv[create.argv.indexOf('--prompt') + 1] ?? '', /tests fail on the widget edge case/);
});

test('escalating from the top Tier is refused with a message, and nothing is written', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', 'opus-high');

  const result = await env.runCli(['escalate']);
  assert.equal(result.code, 1);
  assert.match(result.output, /opus-high is the top Tier; there is no higher Tier/);
  assert.equal(eventsOf(env).length, 1, 'only the start is logged');
  assert.deepEqual(env.readPendingLaunches(), []);
  assert.equal(env.logs('orca-ide').filter((call) => call.argv[1] === 'create').length, 0);
});

test('--to must name a Tier above the current one, and a higher Tier skips Tiers', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', 'sonnet-high');

  const same = await env.runCli(['escalate', '--to', 'sonnet-high']);
  assert.equal(same.code, 1);
  assert.match(same.output, /--to must name a Tier above sonnet-high/);

  const lower = await env.runCli(['escalate', '--to', 'haiku-high']);
  assert.equal(lower.code, 1);
  assert.match(lower.output, /--to must name a Tier above sonnet-high/);

  const unknown = await env.runCli(['escalate', '--to', 'gpt-9']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.output, /no Tier "gpt-9"/);

  assert.equal(eventsOf(env).length, 1, 'refused escalations write nothing');
  assert.deepEqual(env.readPendingLaunches(), []);

  const higher = await env.runCli(['escalate', '--to', 'opus-medium']);
  assert.equal(higher.code, 0, higher.output);
  const [launch] = env.readPendingLaunches();
  assert.equal(launch?.['tier'], 'opus-medium');
  assert.deepEqual(launch?.['escalation'], { fromTier: 'sonnet-high', toTier: 'opus-medium' });
});

test('an Off-Ladder Attempt cannot be escalated, and an ended one cannot either', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_off', null, { route: { harness: 'dsh-tui', model: 'deepseek-pro', effort: 'max', harnessVersion: null } });

  const offLadder = await env.runCli(['escalate']);
  assert.equal(offLadder.code, 1);
  assert.match(offLadder.output, /Off-Ladder Route, which has no Tier to escalate from/);
  assert.deepEqual(env.readPendingLaunches(), []);
});

test('an Attempt that already ended is not escalated again', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', 'haiku-high');
  env.appendEvent({ v: 1, id: 'evt_end', ts: '2026-11-22T10:00:00Z', type: 'attempt.ended', attempt: 'att_one', via: 'cph done', reason: 'done', routeAgain: null, blame: null });

  const result = await env.runCli(['escalate']);
  assert.equal(result.code, 1);
  assert.match(result.output, /Attempt att_one already ended \(done\)/);
  assert.deepEqual(env.readPendingLaunches(), []);
});

test('the wrapper logs the next Attempt as escalated, with its previous Attempt and the note in its prompt', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', 'haiku-high');
  const note = 'tests fail on the widget edge case';

  assert.equal((await env.runCli(['escalate', '--note', note])).code, 0);
  const [launch] = env.readPendingLaunches();
  assert.ok(launch);

  const result = await env.runWrapper({ args: ['--prefill', String(launch['prompt'])] });
  assert.equal(result.code, 0, result.output);

  const started = eventsOf(env).find((event) => event.type === 'attempt.started' && event.attempt !== 'att_one');
  assert.ok(started, 'the next attempt.started was written');
  assert.equal(started['tier'], 'sonnet-high');
  assert.equal(started['prevAttempt'], 'att_one');
  assert.deepEqual(started['escalation'], { fromTier: 'haiku-high', toTier: 'sonnet-high' });
  const prompt = started['prompt'] as { sha256: string; escalationNote: string | null };
  assert.equal(prompt.escalationNote, note);
  assert.equal(env.readBlob(prompt.sha256), String(launch['prompt']));
  assert.match(env.readBlob(prompt.sha256), new RegExp(note));
});

/** Seeds an Attempt on issue 42 that ended as the given reason and Blame, as `cph abandon` records it. */
function seedEnded(env: TestEnv, attempt: string, reason: string, blame: string | null): void {
  env.appendEvent({
    v: 1,
    id: `evt_end_${attempt}`,
    ts: '2026-11-22T10:00:00Z',
    type: 'attempt.ended',
    attempt,
    via: reason === 'abandoned' ? 'cph abandon' : 'cph done',
    reason,
    routeAgain: null,
    blame,
  });
}

test('after an abandon with Blame = spec, the next launch defaults to the same Tier', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', 'sonnet-high');
  seedEnded(env, 'att_one', 'abandoned', 'spec');

  const result = await env.runCli(['start', '42', '--kind', 'implement']);
  assert.equal(result.code, 0, result.output);

  const [launch] = env.readPendingLaunches();
  assert.equal(launch?.['tier'], 'sonnet-high');
  assert.equal(launch?.['override'], false);
  assert.deepEqual(launch?.['tags'], []);
  assert.deepEqual(launch?.['router'], {
    size: 'M',
    verifiable: true,
    source: 'label',
    pick: {
      tier: 'haiku-high',
      route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' },
    },
  });
});

test('a cph escalate whose launch fails leaves the Attempt open, so it can be run again', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', 'haiku-high');

  const failed = await env.runCli(['escalate'], { env: { STUB_ORCA_CREATE_FAIL: '1' } });
  assert.notEqual(failed.code, 0);
  assert.match(failed.output, /could not start the next Attempt .*att_one is still open/);
  assert.equal(eventsOf(env).length, 1);
  assert.deepEqual(env.readPendingLaunches(), []);

  const retried = await env.runCli(['escalate']);
  assert.equal(retried.code, 0, retried.output);
  assert.equal(eventsOf(env).find((event) => event.type === 'attempt.ended')?.['reason'], 'escalated');
});

test('the carried Tier only applies to a launch of the same kind', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', 'sonnet-high', { kind: 'diagnose' });
  seedEnded(env, 'att_one', 'abandoned', 'spec');

  assert.equal((await env.runCli(['start', '42'])).code, 0);
  assert.equal(env.readPendingLaunches()[0]?.['tier'], 'haiku-high');
});

test('an old diagnose Attempt still in the log cannot be escalated, and stays open', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', 'haiku-high', { kind: 'diagnose' });

  const result = await env.runCli(['escalate']);

  assert.notEqual(result.code, 0);
  assert.match(result.output, /att_one is a diagnose Attempt, and diagnose is no longer a Build kind/);
  assert.deepEqual(env.readPendingLaunches(), []);
  assert.equal(eventsOf(env).find((event) => event.type === 'attempt.ended'), undefined);
});

test('an abandon with any other Blame, or none, leaves the next launch on the Router pick', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', 'sonnet-high');
  seedEnded(env, 'att_one', 'abandoned', 'route');

  assert.equal((await env.runCli(['start', '42'])).code, 0);
  assert.equal(env.readPendingLaunches()[0]?.['tier'], 'haiku-high');
});

test('a Blame corrected with cph mark counts toward the carried Tier', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', 'sonnet-high');
  seedEnded(env, 'att_one', 'abandoned', 'route');
  env.appendEvent({ v: 1, id: 'evt_mark', ts: '2026-11-22T11:00:00Z', type: 'attempt.annotated', attempt: 'att_one', blame: 'spec' });

  assert.equal((await env.runCli(['start', '42'])).code, 0);
  assert.equal(env.readPendingLaunches()[0]?.['tier'], 'sonnet-high');
});

test('an Override Tier still beats the carried Tier', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', 'sonnet-high');
  seedEnded(env, 'att_one', 'abandoned', 'spec');

  assert.equal((await env.runCli(['start', '42', '--tier', 'opus-medium'])).code, 0);
  const [launch] = env.readPendingLaunches();
  assert.equal(launch?.['tier'], 'opus-medium');
  assert.equal(launch?.['override'], true);
  assert.deepEqual(launch?.['tags'], ['override']);
});

test('the end menu escalates one Tier up with the typed note and asks nothing more', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();

  const session = env.startWrapper({ args: ['--prefill', '/implement 42'] });
  await session.waitFor(/\[e\]scalate/);
  session.type('e');
  await session.waitFor(/Note for the next Attempt/);
  session.type('tests fail\r');
  const result = await session.exited;
  assert.equal(result.code, 0, result.output);
  assert.doesNotMatch(result.output, /Route again\?|Blame\?/);

  const started = eventsOf(env).find((event) => event.type === 'attempt.started');
  const ended = eventsOf(env).find((event) => event.type === 'attempt.ended');
  assert.equal(ended?.['reason'], 'escalated');
  assert.equal(ended?.['via'], 'menu');
  assert.equal(ended?.['routeAgain'], null);
  assert.equal(ended?.['blame'], null);
  assert.equal(ended?.attempt, started?.attempt);

  const [launch] = env.readPendingLaunches();
  assert.equal(launch?.['tier'], 'sonnet-high');
  assert.equal(launch?.['prevAttempt'], started?.attempt);
  assert.equal(launch?.['escalationNote'], 'tests fail');
  assert.match(String(launch?.['prompt']), /tests fail/);
});

test('a failed launch from the end menu leaves the Attempt open and says to escalate again', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();

  const session = env.startWrapper({ args: ['--prefill', '/implement 42'], env: { STUB_ORCA_CREATE_FAIL: '1' } });
  await session.waitFor(/\[e\]scalate/);
  session.type('e');
  await session.waitFor(/Note for the next Attempt/);
  session.type('\r');
  const result = await session.exited;
  assert.match(result.output, /still open\); run `cph escalate`/);

  assert.equal(eventsOf(env).find((event) => event.type === 'attempt.ended'), undefined);
  assert.deepEqual(env.readPendingLaunches(), []);
});

test('the end menu refuses escalation from the top Tier with a message and keeps asking', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch({ args: ['--tier', 'opus-high'] });

  const session = env.startWrapper({ args: ['--prefill', '/implement 42'] });
  await session.waitFor(/\[e\]scalate/);
  session.type('e');
  await session.waitFor(/no higher Tier to escalate to/);
  session.type('d');
  await session.waitFor(/Route again\?/);
  session.type('x');
  await session.waitFor(/Blame\?/);
  session.type('x');
  const result = await session.exited;
  assert.equal(result.code, 0, result.output);

  assert.equal(eventsOf(env).find((event) => event.type === 'attempt.ended')?.['reason'], 'done');
  assert.deepEqual(env.readPendingLaunches(), []);
});

test('escalating with an empty note logs no note on the next Attempt', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();

  const session = env.startWrapper({ args: ['--prefill', '/implement 42'] });
  await session.waitFor(/\[e\]scalate/);
  session.type('e');
  await session.waitFor(/Note for the next Attempt/);
  session.type('\r');
  assert.equal((await session.exited).code, 0);

  const [launch] = env.readPendingLaunches();
  assert.equal(launch?.['escalationNote'], null);
  assert.equal(launch?.['prompt'], '/implement 42');
});
