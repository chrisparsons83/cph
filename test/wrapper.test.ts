import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { createTestEnv, type StubCall, type TestEnv } from './helpers/harness.js';

interface StartedEvent {
  v: number;
  id: string;
  ts: string;
  type: string;
  attempt: string;
  ticket: { repo: string; issue: number; key: string };
  phase: string;
  kind: string;
  spec: { title: string; bodySha256: string; issueUpdatedAt: string };
  prompt: { sha256: string; escalationNote: null };
  base: { branch: string; sha: string };
  worktree: string;
  branch: string;
  launch: { via: string; orcaWorktreeId: string | null; sessionId: string };
  route: { harness: string; harnessVersion: string | null; model: string; effort: string };
  tier: string | null;
  ladderVersion: number;
  router: {
    size: string | null;
    verifiable: boolean | null;
    source: string;
    pick: {
      tier: string;
      route: { harness: string; harnessVersion: string | null; model: string; effort: string };
    };
  };
  tags: string[];
  overrideNote: null;
  prevAttempt: null;
  escalation: null;
  headroomAtStart: unknown;
}

const PREFILL = '/implement 42';
const ORCA_ARGS = ['--prefill', PREFILL, '--dangerously-skip-permissions'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('a TTY launch with a pending-launch record starts Claude on the planned Route and logs its kind', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();

  const result = await env.runWrapper({ args: ORCA_ARGS });
  assert.equal(result.code, 0, result.output);

  const calls = env.logs('claude');
  assert.ok(
    calls.some((call) => call.argv.includes('--version')),
    'the wrapper reads the Harness version',
  );

  const launch = launchCall(env);
  assert.ok(launch);

  const started = startedEvents(env);
  assert.equal(started.length, 1);
  const event = started[0]!;

  assert.equal(event.type, 'attempt.started');
  assert.equal(event.v, 1);
  assert.match(event.id, /^evt_/);
  assert.ok(!Number.isNaN(Date.parse(event.ts)));
  assert.match(event.attempt, /^att_/);
  assert.equal(event.phase, 'build');
  assert.equal(event.kind, 'implement');

  assert.deepEqual(event.ticket, { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' });
  assert.equal(event.spec.title, 'Build the widget');
  assert.equal(event.spec.issueUpdatedAt, '2026-11-22T09:00:00Z');
  assert.equal(event.spec.bodySha256, hash('Build the widget.\n'));
  assert.equal(env.readBlob(event.spec.bodySha256), 'Build the widget.\n');
  assert.equal(event.prompt.sha256, hash(PREFILL));
  assert.equal(env.readBlob(event.prompt.sha256), PREFILL);
  assert.equal(event.prompt.escalationNote, null);

  assert.deepEqual(event.base, { branch: 'main', sha: env.mainSha });
  assert.equal(event.worktree, env.worktree);
  assert.equal(event.branch, 'issue-42');

  assert.match(event.launch.sessionId, UUID);
  assert.equal(event.launch.sessionId, launch.argv[launch.argv.indexOf('--session-id') + 1]);
  assert.equal(event.launch.via, 'orca-wrapper');
  assert.equal(event.launch.orcaWorktreeId, 'wt-test');

  assert.deepEqual(event.route, {
    harness: 'claude-code',
    harnessVersion: '2.1.328',
    model: 'claude-haiku-5-5',
    effort: 'high',
  });
  assert.equal(event.tier, 'haiku-high');
  assert.equal(event.ladderVersion, 1);
  assert.deepEqual(event.router, {
    size: 'M',
    verifiable: true,
    source: 'label',
    pick: {
      tier: 'haiku-high',
      route: {
        harness: 'claude-code',
        harnessVersion: '2.1.328',
        model: 'claude-haiku-5-5',
        effort: 'high',
      },
    },
  });
  assert.deepEqual(event.tags, []);
  assert.equal(event.overrideNote, null);
  assert.equal(event.prevAttempt, null);
  assert.equal(event.escalation, null);
  assert.equal(event.headroomAtStart, null);

  assert.deepEqual(launch.argv, [
    '--model',
    'claude-haiku-5-5',
    '--effort',
    'high',
    '--session-id',
    event.launch.sessionId,
    ...ORCA_ARGS,
  ]);
  assert.equal(launch.cwd, env.worktree);
  assert.equal(launch.env['CLAUDE_CODE_EFFORT_LEVEL'], 'high');
  assert.equal(launch.env['CLAUDE_CONFIG_DIR'], env.claudeConfig);
  assert.deepEqual(env.readPendingLaunches(), [], 'the record is consumed once');
});

test('a linked issue with no pending-launch record starts plain Claude and logs nothing', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const args = ['--prefill', PREFILL, '--dangerously-skip-permissions'];
  const result = await env.runWrapper({ args });
  assert.equal(result.code, 0, result.output);

  const calls = env.logs('claude');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.argv, args);
  assert.equal(calls[0]!.env['CLAUDE_CODE_EFFORT_LEVEL'], undefined);

  assert.deepEqual(env.events(), []);
  assert.equal(existsSync(join(env.cphHome, 'events.jsonl')), false);
  assert.equal(existsSync(join(env.cphHome, 'blobs')), false);
  assert.deepEqual(env.logs('gh'), [], 'no labels are read on the pass-through path');
  assert.equal(env.logs('orca-ide').length, 1);
});

test('a worktree with no linked issue and no pending-launch record starts plain Claude', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setWorktree({ linkedIssue: null });

  const args = ['--prefill', '/grill-with-docs', '--dangerously-skip-permissions'];
  const result = await env.runWrapper({ args });
  assert.equal(result.code, 0, result.output);

  const calls = env.logs('claude');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.argv, args);
  assert.deepEqual(env.events(), []);
  assert.deepEqual(env.logs('gh'), []);
  assert.equal(env.logs('orca-ide').length, 1);
});

test('a non-TTY call hands off to the real Claude untouched', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const args = ['--dangerously-skip-permissions', '--model', 'orca-chose-this'];
  const result = await env.runWrapper({ args, tty: false });
  assert.equal(result.code, 0, result.output);

  const calls = env.logs('claude');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.argv, args);
  assert.equal(calls[0]!.env['CLAUDE_CODE_EFFORT_LEVEL'], undefined);

  assert.deepEqual(env.events(), []);
  assert.deepEqual(env.logs('orca-ide'), []);
  assert.deepEqual(env.logs('gh'), []);
});

test('pinned model, effort and session flags replace any choice Orca passed', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();

  const result = await env.runWrapper({
    args: [
      '--prefill',
      PREFILL,
      '--model=orca-model',
      '--effort',
      'low',
      '--session-id=orca-session',
      '--dangerously-skip-permissions',
    ],
  });
  assert.equal(result.code, 0, result.output);

  const event = startedEvents(env)[0]!;
  const launch = launchCall(env);
  assert.ok(launch);
  assert.deepEqual(launch.argv, [
    '--model',
    'claude-haiku-5-5',
    '--effort',
    'high',
    '--session-id',
    event.launch.sessionId,
    '--prefill',
    PREFILL,
    '--dangerously-skip-permissions',
  ]);
  assert.equal(launch.argv.filter((arg) => arg === '--model' || arg.startsWith('--model=')).length, 1);
  assert.equal(launch.argv.filter((arg) => arg === '--effort' || arg.startsWith('--effort=')).length, 1);
  assert.equal(
    launch.argv.filter((arg) => arg === '--session-id' || arg.startsWith('--session-id=')).length,
    1,
  );
});

test('an unreadable Orca worktree fails instead of launching an unlogged Attempt', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  writeFileSync(join(env.fixtures, 'worktree.json'), 'not json');

  const result = await env.runWrapper({ args: ORCA_ARGS });
  assert.equal(result.code, 1);
  assert.match(result.output, /worktree show did not return JSON/);
  assert.deepEqual(env.logs('claude'), []);
  assert.deepEqual(env.events(), []);
});

test('the wrapper never calls itself when it is installed as claude', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();

  const result = await env.runWrapper({ args: ORCA_ARGS, wrapperInstalledAsClaude: true });
  assert.equal(result.code, 0, result.output);

  const launches = env.logs('claude').filter((call) => !call.argv.includes('--version'));
  assert.equal(launches.length, 1, 'exactly one real Claude launch');
  assert.equal(startedEvents(env).length, 1);
});

test('a profile pointer sets CLAUDE_CONFIG_DIR the way Orca\'s shell function would', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();

  const pointerDirectory = join(env.home, '.local', 'share', 'orca', 'claude-profiles');
  mkdirSync(pointerDirectory, { recursive: true });
  writeFileSync(join(pointerDirectory, 'selected'), `${env.profileDir}\n`);

  const result = await env.runWrapper({
    args: ORCA_ARGS,
    env: {
      ORCA_CLAUDE_PROFILE_POINTER: '~/.local/share/orca/claude-profiles/selected',
      CLAUDE_CONFIG_DIR: undefined,
      ORCA_CLAUDE_INJECTED_CONFIG_DIR: undefined,
    },
  });
  assert.equal(result.code, 0, result.output);

  const launch = launchCall(env);
  assert.ok(launch);
  assert.equal(launch.env['CLAUDE_CONFIG_DIR'], env.profileDir);
  assert.equal(launch.env['ORCA_CLAUDE_INJECTED_CONFIG_DIR'], env.profileDir);
  assert.equal(statSync(env.profileDir).mode & 0o777, 0o700);
  assert.equal(startedEvents(env).length, 1);
});

test('an unset CPH_HOME puts the event store under XDG_DATA_HOME', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const xdg = join(env.root, 'xdg');
  const storeEnv = { CPH_HOME: undefined, XDG_DATA_HOME: xdg };
  await env.planLaunch({ env: storeEnv });
  const result = await env.runWrapper({ args: ORCA_ARGS, env: storeEnv });
  assert.equal(result.code, 0, result.output);

  const eventsPath = join(xdg, 'cph', 'events.jsonl');
  assert.equal(existsSync(eventsPath), true);
  const types = readFileSync(eventsPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => (JSON.parse(line) as { type: string }).type);
  assert.deepEqual(types, ['attempt.started', 'attempt.ended', 'attempt.observed']);
  assert.equal(existsSync(join(env.cphHome, 'events.jsonl')), false);
});

test('an unset CPH_HOME and XDG_DATA_HOME falls back to ~/.local/share/cph', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const storeEnv = { CPH_HOME: undefined, XDG_DATA_HOME: undefined, HOME: env.home };
  await env.planLaunch({ env: storeEnv });
  const result = await env.runWrapper({ args: ORCA_ARGS, env: storeEnv });
  assert.equal(result.code, 0, result.output);

  const eventsPath = join(env.home, '.local', 'share', 'cph', 'events.jsonl');
  assert.equal(existsSync(eventsPath), true);
  const types = readFileSync(eventsPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => (JSON.parse(line) as { type: string }).type);
  assert.deepEqual(types, ['attempt.started', 'attempt.ended', 'attempt.observed']);
  assert.equal(existsSync(join(env.cphHome, 'events.jsonl')), false);
});

test('the wrapper runs the planned Route instead of routing the labels again', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await env.planLaunch({ args: ['--tier', 'sonnet-high'] });
  // If the wrapper routed again it would pick haiku-high for these labels.
  env.setIssue({ labels: [{ name: 'size:m' }, { name: 'verifiable:yes' }] });
  const before = env.issueCalls();

  const result = await env.runWrapper({ args: ORCA_ARGS });
  assert.equal(result.code, 0, result.output);
  assert.equal(env.issueCalls(), before, 'the wrapper reads no issue on a routed launch');

  const event = startedEvents(env)[0]!;
  assert.equal(event.tier, 'sonnet-high');
  assert.deepEqual(event.tags, ['override']);
  const launch = launchCall(env);
  assert.ok(launch);
  assert.deepEqual(launch.argv.slice(0, 4), [
    '--model',
    'claude-sonnet-5-5',
    '--effort',
    'high',
  ]);
});

function launchCall(env: TestEnv): StubCall | undefined {
  return env.logs('claude').find((call) => !call.argv.includes('--version'));
}

function startedEvents(env: TestEnv): StartedEvent[] {
  return env.events().filter((event) => event['type'] === 'attempt.started') as unknown as StartedEvent[];
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

test('a Claude Attempt records Headroom at start from the latest quota sample', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const now = Date.now();
  const iso = (offsetMs: number): string => new Date(now + offsetMs).toISOString();
  env.appendQuotaSample({ at: iso(-3 * 60_000), fiveHour: [10, iso(3_600_000)], sevenDay: [30, iso(86_400_000)] });
  env.appendQuotaSample({ at: iso(-60_000), session: 'sess-newer', fiveHour: [12, iso(3_600_000)], sevenDay: [31, iso(86_400_000)] });
  await env.planLaunch();

  const result = await env.runWrapper({ args: ORCA_ARGS });
  assert.equal(result.code, 0, result.output);

  assert.deepEqual(startedEvents(env)[0]?.headroomAtStart, {
    sampledAt: iso(-60_000),
    fiveHour: { usedPct: 12, resetsAt: iso(3_600_000) },
    sevenDay: { usedPct: 31, resetsAt: iso(86_400_000) },
  });
});

test('Headroom at start leaves out a window that has already reset', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const now = Date.now();
  const iso = (offsetMs: number): string => new Date(now + offsetMs).toISOString();
  env.appendQuotaSample({ at: iso(-60_000), fiveHour: [90, iso(-1_000)], sevenDay: [31, iso(86_400_000)] });
  await env.planLaunch();

  await env.runWrapper({ args: ORCA_ARGS });

  assert.deepEqual(startedEvents(env)[0]?.headroomAtStart, {
    sampledAt: iso(-60_000),
    fiveHour: null,
    sevenDay: { usedPct: 31, resetsAt: iso(86_400_000) },
  });
});
