import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { createTestEnv, END_MENU_PROMPTS, type TestEnv } from './helpers/harness.js';

const ORCA_ARGS = ['--prefill', '/implement 42'];

interface Event {
  type: string;
  attempt: string;
  [field: string]: unknown;
}

test('the end menu records abandon and its Blame once the Harness exits', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await env.planLaunch();
  const result = await env.runWrapper({ args: ORCA_ARGS, endMenuKeys: ['a', 's'] });
  assert.equal(result.code, 0, result.output);

  const [started, ended, ...rest] = events(env);
  assert.equal(rest.length, 0);
  assert.equal(started?.type, 'attempt.started');
  assert.deepEqual(endFields(ended), {
    type: 'attempt.ended',
    attempt: started?.attempt,
    reason: 'abandoned',
    via: 'menu',
    blame: 'spec',
  });
});

test('a skipped Blame on abandon is recorded as null', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await env.planLaunch();
  const result = await env.runWrapper({ args: ORCA_ARGS, endMenuKeys: ['a', 'q'] });
  assert.equal(result.code, 0, result.output);

  const [started, ended] = events(env);
  assert.deepEqual(endFields(ended), {
    type: 'attempt.ended',
    attempt: started?.attempt,
    reason: 'abandoned',
    via: 'menu',
    blame: null,
  });
});

for (const [label, key] of [['Enter', '\r'], ['a newline', '\n'], ['d', 'd']] as const) {
  test(`${label} at the end menu records done with no further questions`, async (t) => {
    const env = createTestEnv();
    t.after(() => env.cleanup());

    await env.planLaunch();
    const result = await env.runWrapper({ args: ORCA_ARGS, endMenuKeys: [key] });
    assert.equal(result.code, 0, result.output);
    assert.doesNotMatch(result.output, END_MENU_PROMPTS[1]!);

    const [started, ended] = events(env);
    assert.deepEqual(endFields(ended), {
      type: 'attempt.ended',
      attempt: started?.attempt,
      reason: 'done',
      via: 'menu',
      blame: null,
    });
  });
}

test('the end menu ignores keys that are not an end reason', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await env.planLaunch();
  const session = env.startWrapper({ args: ORCA_ARGS });
  await session.waitFor(END_MENU_PROMPTS[0]!);
  session.type('z');
  session.type('a');
  await session.waitFor(END_MENU_PROMPTS[1]!);
  session.type('r');
  const result = await session.exited;
  assert.equal(result.code, 0, result.output);

  const ended = events(env)[1];
  assert.equal(ended?.['reason'], 'abandoned');
  assert.equal(ended?.['blame'], 'route');
});

test('the wrapper exits with the Harness exit code after the end menu', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await env.planLaunch();
  const result = await env.runWrapper({ args: ORCA_ARGS, env: { STUB_CLAUDE_EXIT: '3' } });
  assert.equal(result.code, 3, result.output);
  assert.equal(events(env)[1]?.['reason'], 'done');
});

test('closing the tab at the end menu records the end with no reason and asks nothing more', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await env.planLaunch();
  const session = env.startWrapper({ args: ORCA_ARGS });
  await session.waitFor(END_MENU_PROMPTS[0]!);
  session.signal('SIGHUP');
  const result = await session.exited;
  assert.equal(result.code, 129, result.output);
  assert.doesNotMatch(result.output, END_MENU_PROMPTS[1]!);

  const [started, ended, ...rest] = events(env);
  assert.equal(rest.length, 0);
  assert.deepEqual(endFields(ended), {
    type: 'attempt.ended',
    attempt: started?.attempt,
    reason: null,
    via: 'sighup',
    blame: null,
  });
});

test('closing the tab while the Harness runs records the end and hangs up the Harness', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await env.planLaunch();
  const session = env.startWrapper({ args: ORCA_ARGS, env: { STUB_CLAUDE_HANG: '1' } });
  await session.waitFor(/claude stub running/);
  session.signal('SIGHUP');
  const result = await session.exited;
  assert.equal(result.code, 129, result.output);
  assert.doesNotMatch(result.output, END_MENU_PROMPTS[0]!);

  const [started, ended, ...rest] = events(env);
  assert.equal(rest.length, 0);
  assert.equal(ended?.attempt, started?.attempt);
  assert.equal(ended?.['via'], 'sighup');
  assert.equal(ended?.['reason'], null);
  assert.deepEqual(env.logs('claude-signals').map((entry) => entry as unknown), [{ signal: 'SIGHUP' }]);
});

test('cph done from the worktree ends the running Attempt, and the end menu is skipped', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const quit = join(env.root, 'quit');
  await env.planLaunch();
  const session = env.startWrapper({ args: ORCA_ARGS, env: { STUB_CLAUDE_UNTIL_FILE: quit } });
  await session.waitFor(/claude stub running/);

  const done = await env.runCli(['done']);
  assert.equal(done.code, 0, done.output);

  writeFileSync(quit, '');
  const result = await session.exited;
  assert.equal(result.code, 0, result.output);
  assert.doesNotMatch(result.output, END_MENU_PROMPTS[0]!);

  const [started, ended, ...rest] = events(env);
  assert.equal(rest.length, 0);
  assert.deepEqual(endFields(ended), {
    type: 'attempt.ended',
    attempt: started?.attempt,
    reason: 'done',
    via: 'cph done',
    blame: null,
  });
});

test('closing the tab after cph done writes nothing more', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await env.planLaunch();
  const session = env.startWrapper({ args: ORCA_ARGS, env: { STUB_CLAUDE_HANG: '1' } });
  await session.waitFor(/claude stub running/);
  assert.equal((await env.runCli(['abandon'])).code, 0);
  session.signal('SIGHUP');
  await session.exited;

  const ended = events(env).filter((event) => event.type === 'attempt.ended');
  assert.equal(ended.length, 1);
  assert.equal(ended[0]?.['via'], 'cph abandon');
});

test('cph abandon --blame finds the newest Attempt from a subdirectory of its worktree', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  seedStarted(env, 'att_old', env.worktree);
  seedStarted(env, 'att_other', join(env.root, 'elsewhere'));
  seedStarted(env, 'att_new', env.worktree);
  const subdirectory = join(env.worktree, 'src');
  mkdirSync(subdirectory);

  const result = await env.runCli(['abandon', '--blame', 'environment'], { cwd: subdirectory });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /att_new/);

  const ended = events(env).slice(3);
  assert.equal(ended.length, 1);
  assert.deepEqual(endFields(ended[0]), {
    type: 'attempt.ended',
    attempt: 'att_new',
    reason: 'abandoned',
    via: 'cph abandon',
    blame: 'environment',
  });
});

test('cph done finds an Attempt whose Harness was launched from a subdirectory', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const subdirectory = join(env.worktree, 'packages', 'app');
  mkdirSync(subdirectory, { recursive: true });
  seedStarted(env, 'att_sub', subdirectory);

  const result = await env.runCli(['done']);
  assert.equal(result.code, 0, result.output);
  assert.equal(events(env)[1]?.attempt, 'att_sub');
});

test('cph abandon rejects an unknown Blame', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', env.worktree);

  const result = await env.runCli(['abandon', '--blame', 'luck']);
  assert.equal(result.code, 1);
  assert.match(result.output, /route, spec or environment/);
  assert.equal(events(env).length, 1);
});

test('cph done refuses an Attempt that has already ended and points at cph mark', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', env.worktree);
  env.appendEvent({
    v: 1,
    id: 'evt_end',
    ts: '2026-11-22T10:00:00Z',
    type: 'attempt.ended',
    attempt: 'att_one',
    reason: null,
    via: 'sighup',
    blame: null,
  });

  const result = await env.runCli(['done']);
  assert.equal(result.code, 1);
  assert.match(result.output, /already ended/);
  assert.match(result.output, /cph mark att_one/);
  assert.equal(events(env).length, 2);
});

test('cph done outside any Attempt worktree fails without writing', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', join(env.root, 'elsewhere'));

  const result = await env.runCli(['done']);
  assert.equal(result.code, 1);
  assert.match(result.output, /no Attempt/);
  assert.equal(events(env).length, 1);
});

test('cph mark appends a correction and leaves earlier lines untouched', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await env.planLaunch();
  const session = env.startWrapper({ args: ORCA_ARGS, env: { STUB_CLAUDE_HANG: '1' } });
  await session.waitFor(/claude stub running/);
  session.signal('SIGHUP');
  await session.exited;
  const before = readFileSync(join(env.cphHome, 'events.jsonl'), 'utf8');
  const attempt = events(env)[0]!.attempt;

  const result = await env.runCli([
    'mark',
    attempt,
    '--reason',
    'abandoned',
    '--blame',
    'spec',
    '--note',
    'spec missed the migration',
  ]);
  assert.equal(result.code, 0, result.output);

  const after = readFileSync(join(env.cphHome, 'events.jsonl'), 'utf8');
  assert.ok(after.startsWith(before), 'earlier lines are never rewritten');
  const added = events(env).slice(2);
  assert.equal(added.length, 1);
  assert.deepEqual(endFields(added[0]), {
    type: 'attempt.annotated',
    attempt,
    endReason: 'abandoned',
    blame: 'spec',
    note: 'spec missed the migration',
  });
});

test('cph mark records only the fields given, so later marks leave earlier fields alone', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', join(env.root, 'gone'));

  assert.equal((await env.runCli(['mark', 'att_one', '--blame', 'spec'])).code, 0);
  assert.equal((await env.runCli(['mark', 'att_one', '--reason=done'])).code, 0);

  const [, first, second] = events(env);
  assert.deepEqual(endFields(first), { type: 'attempt.annotated', attempt: 'att_one', blame: 'spec' });
  assert.deepEqual(endFields(second), {
    type: 'attempt.annotated',
    attempt: 'att_one',
    endReason: 'done',
  });
});

test('cph mark refuses an unknown Attempt, a bad value or nothing to record', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one', env.worktree);

  const unknown = await env.runCli(['mark', 'att_missing', '--reason', 'done']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.output, /no Attempt att_missing/);

  const badReason = await env.runCli(['mark', 'att_one', '--reason', 'shipped']);
  assert.equal(badReason.code, 1);
  assert.match(badReason.output, /done, escalated or abandoned/);

  const routeAgain = await env.runCli(['mark', 'att_one', '--route-again', 'yes']);
  assert.equal(routeAgain.code, 1);
  assert.match(routeAgain.output, /Unknown option '--route-again'/);

  const nothing = await env.runCli(['mark', 'att_one']);
  assert.equal(nothing.code, 1);
  assert.match(nothing.output, /--reason/);

  assert.equal(events(env).length, 1);
});

function seedStarted(env: TestEnv, attempt: string, worktree: string): void {
  env.appendEvent({
    v: 1,
    id: `evt_${attempt}`,
    ts: '2026-11-22T09:30:00Z',
    type: 'attempt.started',
    attempt,
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    worktree,
  });
}

/** The end and annotation events; collection snapshots are tested in collect.test.ts. */
function events(env: TestEnv): Event[] {
  return (env.events() as Event[]).filter((event) => event.type !== 'attempt.observed');
}

function endFields(event: Event | undefined): Record<string, unknown> {
  assert.ok(event);
  const { v, id, ts, ...fields } = event as Event & { v: unknown; id: unknown; ts: unknown };
  assert.equal(v, 1);
  assert.match(String(id), /^evt_/);
  assert.ok(!Number.isNaN(Date.parse(String(ts))));
  return fields;
}
