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
  spec: { title: string; bodySha256: string; issueUpdatedAt: string };
  prompt: { sha256: string; escalationNote: null };
  base: { branch: string; sha: string };
  worktree: string;
  branch: string;
  launch: { via: string; orcaWorktreeId: string | null; sessionId: string };
  route: { harness: string; harnessVersion: string | null; model: string; effort: string };
  tier: string;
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
  headroomAtStart: null;
}

const PREFILL = 'https://github.com/acme/widgets/issues/42';
const ORCA_ARGS = ['--prefill', PREFILL, '--dangerously-skip-permissions'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('a TTY launch with a linked issue and labels starts Claude on the Tier Route and logs it', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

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
});

test('a worktree with no linked issue starts plain Claude and logs nothing', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setWorktree({ linkedIssue: null });

  const args = ['--dangerously-skip-permissions'];
  const result = await env.runWrapper({ args });
  assert.equal(result.code, 0, result.output);

  const calls = env.logs('claude');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.argv, args);
  assert.equal(calls[0]!.env['CLAUDE_CODE_EFFORT_LEVEL'], undefined);

  assert.deepEqual(env.events(), []);
  assert.equal(existsSync(join(env.cphHome, 'events.jsonl')), false);
  assert.equal(existsSync(join(env.cphHome, 'blobs')), false);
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

  const result = await env.runWrapper({ args: ORCA_ARGS, wrapperInstalledAsClaude: true });
  assert.equal(result.code, 0, result.output);

  const launches = env.logs('claude').filter((call) => !call.argv.includes('--version'));
  assert.equal(launches.length, 1, 'exactly one real Claude launch');
  assert.equal(startedEvents(env).length, 1);
});

test('a profile pointer sets CLAUDE_CONFIG_DIR the way Orca\'s shell function would', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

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
  const result = await env.runWrapper({
    args: ORCA_ARGS,
    env: { CPH_HOME: undefined, XDG_DATA_HOME: xdg },
  });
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

  const result = await env.runWrapper({
    args: ORCA_ARGS,
    env: { CPH_HOME: undefined, XDG_DATA_HOME: undefined, HOME: env.home },
  });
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

test('the rule table picks every Claude starting Tier and never Opus-high', async (t) => {
  const cases: Array<{
    name: string;
    labels: string[];
    tier: string;
    model: string;
    effort: string;
    size: string | null;
    verifiable: boolean | null;
    source: string;
    tags: string[];
  }> = [
    {
      name: 'S, verifiable no',
      labels: ['size:s', 'verifiable:no'],
      tier: 'haiku-high',
      model: 'claude-haiku-5-5',
      effort: 'high',
      size: 'S',
      verifiable: false,
      source: 'label',
      tags: [],
    },
    {
      name: 'M, verifiable no',
      labels: ['size:m', 'verifiable:no'],
      tier: 'sonnet-high',
      model: 'claude-sonnet-5-5',
      effort: 'high',
      size: 'M',
      verifiable: false,
      source: 'label',
      tags: [],
    },
    {
      name: 'L, verifiable yes',
      labels: ['size:l', 'verifiable:yes'],
      tier: 'sonnet-high',
      model: 'claude-sonnet-5-5',
      effort: 'high',
      size: 'L',
      verifiable: true,
      source: 'label',
      tags: [],
    },
    {
      name: 'L, verifiable no',
      labels: ['size:l', 'verifiable:no'],
      tier: 'opus-medium',
      model: 'claude-opus-5-5',
      effort: 'medium',
      size: 'L',
      verifiable: false,
      source: 'label',
      tags: [],
    },
    {
      name: 'no labels',
      labels: [],
      tier: 'sonnet-high',
      model: 'claude-sonnet-5-5',
      effort: 'high',
      size: null,
      verifiable: null,
      source: 'default',
      tags: ['unscored'],
    },
    {
      name: 'size without verifiable',
      labels: ['size:m'],
      tier: 'sonnet-high',
      model: 'claude-sonnet-5-5',
      effort: 'high',
      size: 'M',
      verifiable: null,
      source: 'default',
      tags: ['unscored'],
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async () => {
      const env = createTestEnv();
      try {
        env.setIssue({ labels: item.labels.map((name) => ({ name })) });
        const result = await env.runWrapper({ args: ORCA_ARGS });
        assert.equal(result.code, 0, result.output);

        const event = startedEvents(env)[0]!;
        assert.equal(event.tier, item.tier);
        assert.notEqual(event.tier, 'opus-high');
        assert.deepEqual(event.route, {
          harness: 'claude-code',
          harnessVersion: '2.1.328',
          model: item.model,
          effort: item.effort,
        });
        assert.equal(event.router.size, item.size);
        assert.equal(event.router.verifiable, item.verifiable);
        assert.equal(event.router.source, item.source);
        assert.deepEqual(event.tags, item.tags);

        const launch = launchCall(env);
        assert.ok(launch);
        assert.deepEqual(launch.argv.slice(0, 4), [
          '--model',
          item.model,
          '--effort',
          item.effort,
        ]);
      } finally {
        env.cleanup();
      }
    });
  }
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
