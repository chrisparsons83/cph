import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { createTestEnv, type StubCall, type TestEnv } from './helpers/harness.js';

interface StartedEvent {
  attempt: string;
  kind: string;
  prompt: { sha256: string };
  launch: { via: string; orcaWorktreeId: string | null; sessionId: string | null; claudeConfigDir: string | null };
  route: { harness: string; harnessVersion: string | null; model: string; effort: string };
  tier: string | null;
  tags: string[];
  headroomAtStart: unknown;
  router: {
    pick: { tier: string; route: { harness: string; harnessVersion: string | null; model: string; effort: string } };
  };
}

const PREFILL = '/implement 42';
const DSH_VERSION = '0.20.1';

test('a dsh-tui Route planned for dsh starts dsh-tui with the Route saved and the prompt passed', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.appendQuotaSample({
    at: new Date(Date.now() - 60_000).toISOString(),
    sevenDay: [20, new Date(Date.now() + 86_400_000).toISOString()],
  });
  await env.planLaunch({ args: ['--size', 's', '--verifiable', 'yes'] });

  const result = await env.runWrapper({
    wrapper: 'dsh',
    args: ['.'],
    // dsh-tui must find both saved preferences already written when it boots.
    env: { STUB_DSH_REQUIRE_PREFS: '1' },
  });
  assert.equal(result.code, 0, result.output);

  assert.deepEqual(readJson(join(env.home, '.dsh-tui', 'model.json')), {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
  });
  assert.deepEqual(readJson(join(env.home, '.dsh-tui', 'effort.json')), { effort: 'high' });

  const launch = dshLaunchCall(env);
  assert.ok(launch);
  assert.deepEqual(launch.argv, ['.', '--', PREFILL]);
  assert.equal(launch.cwd, env.worktree);

  const event = startedEvents(env)[0]!;
  assert.equal(event.kind, 'implement');
  assert.equal(event.tier, 'flash-high');
  assert.deepEqual(event.route, {
    harness: 'dsh-tui',
    harnessVersion: DSH_VERSION,
    model: 'deepseek-flash',
    effort: 'high',
  });
  assert.deepEqual(event.router.pick, {
    tier: 'flash-high',
    route: {
      harness: 'dsh-tui',
      harnessVersion: DSH_VERSION,
      model: 'deepseek-flash',
      effort: 'high',
    },
  });
  assert.deepEqual(event.tags, []);
  assert.equal(event.launch.sessionId, null);
  assert.equal(event.launch.claudeConfigDir, null);
  assert.equal(event.headroomAtStart, null, 'Headroom is Claude quota, so a dsh Attempt records none');
  assert.equal(env.readBlob(event.prompt.sha256), PREFILL);
  assert.deepEqual(env.readPendingLaunches(), [], 'the record is consumed once');
  assert.deepEqual(
    env.logs('claude'),
    [],
    'a planned dsh Route never starts Claude Code',
  );
});

test('a dsh Route starts dsh-tui even when Orca went through the claude wrapper', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch({ args: ['--size', 's', '--verifiable', 'yes'] });

  const result = await env.runWrapper({
    args: ['--prefill', PREFILL, '--dangerously-skip-permissions'],
  });
  assert.equal(result.code, 0, result.output);

  assert.deepEqual(readJson(join(env.home, '.dsh-tui', 'effort.json')), { effort: 'high' });
  const launch = dshLaunchCall(env);
  assert.ok(launch);
  assert.deepEqual(
    launch.argv,
    ['.', '--', PREFILL],
    'orca’s Claude-only arguments are dropped, and the prompt still reaches dsh',
  );
  assert.deepEqual(env.logs('claude'), []);
  assert.equal(startedEvents(env)[0]!.route.harness, 'dsh-tui');
});

test('a Claude Tier starts Claude Code even when Orca went through the dsh wrapper', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch({ args: ['--tier', 'sonnet-high'] });

  const result = await env.runWrapper({ wrapper: 'dsh', args: ['.'] });
  assert.equal(result.code, 0, result.output);

  const event = startedEvents(env)[0]!;
  const launch = claudeLaunchCall(env);
  assert.ok(launch);
  assert.deepEqual(launch.argv, [
    '--model',
    'claude-sonnet-5-5',
    '--effort',
    'high',
    '--session-id',
    event.launch.sessionId,
    '--prefill',
    PREFILL,
  ]);
  assert.equal(launch.env['CLAUDE_CODE_EFFORT_LEVEL'], 'high');
  assert.match(String(event.launch.sessionId), /^[0-9a-f-]{36}$/);
  assert.deepEqual(event.route, {
    harness: 'claude-code',
    harnessVersion: '2.1.328',
    model: 'claude-sonnet-5-5',
    effort: 'high',
  });
  assert.deepEqual(env.logs('dsh-tui'), [], 'a planned Claude Tier never starts dsh-tui');
  assert.equal(existsSync(join(env.home, '.dsh-tui', 'model.json')), false);
});

test('a Claude Tier still gets its prompt when a dsh invocation carries --prefill', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch({ args: ['--tier', 'sonnet-high'] });

  const result = await env.runWrapper({
    wrapper: 'dsh',
    args: ['.', '--prefill', PREFILL],
  });
  assert.equal(result.code, 0, result.output);

  const event = startedEvents(env)[0]!;
  const launch = claudeLaunchCall(env);
  assert.ok(launch);
  assert.deepEqual(launch.argv, [
    '--model',
    'claude-sonnet-5-5',
    '--effort',
    'high',
    '--session-id',
    event.launch.sessionId,
    '--prefill',
    PREFILL,
  ]);
});

test('from the dsh wrapper, no pending-launch record starts plain dsh-tui .', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const result = await env.runWrapper({ wrapper: 'dsh', args: ['.'] });
  assert.equal(result.code, 0, result.output);

  const calls = env.logs('dsh-tui');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.argv, ['.']);
  assert.deepEqual(env.events(), []);
  assert.equal(env.logs('orca-ide').length, 1, 'the worktree is read to look for a record');
  assert.deepEqual(env.logs('gh'), []);
  assert.equal(existsSync(join(env.home, '.dsh-tui')), false);
});

test('a non-TTY call from the dsh wrapper hands off to the real dsh-tui untouched', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const args = ['.', '--backend', 'claude'];
  const result = await env.runWrapper({ wrapper: 'dsh', args, tty: false });
  assert.equal(result.code, 0, result.output);

  const calls = env.logs('dsh-tui');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.argv, args);
  assert.deepEqual(env.events(), []);
  assert.deepEqual(env.logs('orca-ide'), []);
});

test('the dsh wrapper never calls itself when it is installed as dsh-tui', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch({ args: ['--size', 's', '--verifiable', 'yes'] });

  const result = await env.runWrapper({
    wrapper: 'dsh',
    args: ['.'],
    wrapperInstalledAsDsh: true,
  });
  assert.equal(result.code, 0, result.output);

  const launches = env.logs('dsh-tui').filter((call) => !call.argv.includes('--version'));
  assert.equal(launches.length, 1, 'exactly one real dsh-tui launch');
  assert.equal(startedEvents(env).length, 1);
});

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

function dshLaunchCall(env: TestEnv): StubCall | undefined {
  return env.logs('dsh-tui').find((call) => !call.argv.includes('--version'));
}

function claudeLaunchCall(env: TestEnv): StubCall | undefined {
  return env.logs('claude').find((call) => !call.argv.includes('--version'));
}

function startedEvents(env: TestEnv): StartedEvent[] {
  return env.events().filter((event) => event['type'] === 'attempt.started') as unknown as StartedEvent[];
}
