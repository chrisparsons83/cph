import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { createTestEnv, type StubCall, type TestEnv } from './helpers/harness.js';

const CLAUDE_HAIKU = { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' };

function orcaCreate(env: TestEnv): StubCall | undefined {
  return env.logs('orca-ide').find((call) => call.argv[0] === 'worktree' && call.argv[1] === 'create');
}

function pending(env: TestEnv): Record<string, unknown> {
  const [launch] = env.readPendingLaunches();
  assert.ok(launch, 'a pending-launch record was written');
  return launch;
}

function startedEvent(env: TestEnv): Record<string, unknown> {
  const event = env.events().find((candidate) => candidate['type'] === 'attempt.started');
  assert.ok(event, 'attempt.started was written');
  return event;
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

test('cph start routes from labels and asks Orca for a Claude worktree with the skill prompt', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const result = await env.runCli(['start', '42', '--kind', 'implement']);
  assert.equal(result.code, 0, result.output);

  const launch = pending(env);
  assert.equal(launch['v'], 1);
  assert.match(String(launch['id']), /^pln_/);
  assert.ok(!Number.isNaN(Date.parse(String(launch['ts']))));
  assert.equal(launch['key'], 'acme/widgets#42');
  assert.equal(launch['kind'], 'implement');
  assert.deepEqual(launch['project'], { repo: 'acme/widgets' });
  assert.equal(launch['issue'], 42);
  assert.equal(launch['prompt'], '/implement 42');
  assert.deepEqual(launch['route'], CLAUDE_HAIKU);
  assert.equal(launch['tier'], 'haiku-high');
  assert.equal(launch['ladderVersion'], 1);
  assert.deepEqual(launch['router'], {
    size: 'M',
    verifiable: true,
    source: 'label',
    pick: { tier: 'haiku-high', route: CLAUDE_HAIKU },
  });
  assert.deepEqual(launch['tags'], []);
  assert.equal(launch['override'], false);
  assert.equal(launch['note'], null);
  assert.equal(launch['prevAttempt'], null);
  assert.equal(launch['escalation'], null);
  assert.deepEqual(launch['spec'], {
    title: 'Build the widget',
    bodySha256: hash('Build the widget.\n'),
    issueUpdatedAt: '2026-11-22T09:00:00Z',
  });
  assert.equal(env.readBlob(String((launch['spec'] as { bodySha256: string }).bodySha256)), 'Build the widget.\n');

  const create = orcaCreate(env);
  assert.ok(create);
  assert.deepEqual(create.argv, [
    'worktree',
    'create',
    '--no-parent',
    '--name',
    'implement-42',
    '--issue',
    '42',
    '--agent',
    'claude',
    '--prompt',
    '/implement 42',
  ]);
  assert.equal(create.cwd, env.worktree);
});

test('cph start then the wrapper launches the planned Route, logs its kind and deletes the record', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();

  const before = env.issueCalls();
  const result = await env.runWrapper({
    args: ['--prefill', '/implement 42', '--dangerously-skip-permissions'],
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(env.issueCalls(), before, 'the wrapper does not re-read the issue or its labels');

  const started = startedEvent(env);
  assert.equal(started['kind'], 'implement');
  assert.deepEqual(started['ticket'], { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' });
  assert.deepEqual(started['route'], { ...CLAUDE_HAIKU, harnessVersion: '2.1.328' });
  assert.equal(started['tier'], 'haiku-high');
  assert.equal(started['ladderVersion'], 1);
  assert.deepEqual(started['router'], {
    size: 'M',
    verifiable: true,
    source: 'label',
    pick: {
      tier: 'haiku-high',
      route: { ...CLAUDE_HAIKU, harnessVersion: '2.1.328' },
    },
  });
  assert.deepEqual(started['tags'], []);
  assert.equal(started['overrideNote'], null);
  assert.equal(started['prevAttempt'], null);
  assert.equal(started['escalation'], null);
  assert.deepEqual(started['spec'], pendingSpec());
  assert.equal((started['prompt'] as { sha256: string }).sha256, hash('/implement 42'));
  assert.equal(env.readBlob((started['prompt'] as { sha256: string }).sha256), '/implement 42');

  assert.deepEqual(env.readPendingLaunches(), [], 'the wrapper deletes the record it used');

  const launch = env.logs('claude').find((call) => !call.argv.includes('--version'));
  assert.ok(launch);
  assert.deepEqual(launch.argv.slice(0, 4), ['--model', 'claude-haiku-5-5', '--effort', 'high']);
});

test('cph start --kind diagnose prompts with the diagnosis skill', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await env.planLaunch({ kind: 'diagnose' });

  assert.equal(pending(env)['prompt'], '/diagnosing-bugs 42');
  assert.equal(pending(env)['kind'], 'diagnose');
  const args = orcaCreate(env)?.argv ?? [];
  assert.deepEqual(args.slice(args.indexOf('--prompt')), ['--prompt', '/diagnosing-bugs 42']);

  const result = await env.runWrapper({ args: ['--prefill', '/diagnosing-bugs 42'] });
  assert.equal(result.code, 0, result.output);
  assert.equal(startedEvent(env)['kind'], 'diagnose');
});

test('--size and --verifiable beat the labels and are recorded with source flag', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await env.planLaunch({ args: ['--size', 'l', '--verifiable', 'no'] });

  const launch = pending(env);
  assert.deepEqual(launch['route'], {
    harness: 'claude-code',
    model: 'claude-opus-5-5',
    effort: 'medium',
  });
  assert.equal(launch['tier'], 'opus-medium');
  assert.deepEqual(launch['router'], {
    size: 'L',
    verifiable: false,
    source: 'flag',
    pick: {
      tier: 'opus-medium',
      route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' },
    },
  });
});

test('a dsh Route asks Orca for the dsh agent and never passes --model', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await env.planLaunch({ args: ['--size', 's', '--verifiable', 'yes'] });

  const launch = pending(env);
  assert.deepEqual(launch['route'], {
    harness: 'dsh-tui',
    model: 'deepseek-flash',
    effort: 'high',
  });
  assert.equal(launch['tier'], 'flash-high');

  const create = orcaCreate(env);
  assert.ok(create);
  assert.equal(create.argv[create.argv.indexOf('--agent') + 1], 'dsh');
  assert.ok(!create.argv.includes('--model'), 'Orca is never told a model for dsh');
});

test('--tier logs the override, keeps the Router pick, and the wrapper launches what was planned', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await env.planLaunch({ args: ['--tier', 'opus-high', '--note', 'the customer is watching'] });

  const launch = pending(env);
  assert.equal(launch['tier'], 'opus-high');
  assert.deepEqual(launch['tags'], ['override']);
  assert.equal(launch['override'], true);
  assert.equal(launch['note'], 'the customer is watching');
  assert.deepEqual(launch['route'], {
    harness: 'claude-code',
    model: 'claude-opus-5-5',
    effort: 'high',
  });
  assert.equal((launch['router'] as { pick: { tier: string } }).pick.tier, 'haiku-high');

  // Labels now disagree with the plan; the wrapper must still run the planned Route.
  env.setIssue({ labels: [{ name: 'size:l' }, { name: 'verifiable:no' }] });
  const before = env.issueCalls();
  const result = await env.runWrapper({ args: ['--prefill', '/implement 42'] });
  assert.equal(result.code, 0, result.output);
  assert.equal(env.issueCalls(), before);

  const started = startedEvent(env);
  assert.equal(started['tier'], 'opus-high');
  assert.deepEqual(started['tags'], ['override']);
  assert.equal(started['overrideNote'], 'the customer is watching');
  assert.deepEqual(started['route'], {
    harness: 'claude-code',
    model: 'claude-opus-5-5',
    effort: 'high',
    harnessVersion: '2.1.328',
  });
  assert.equal((started['router'] as { pick: { tier: string } }).pick.tier, 'haiku-high');
});

test('--route logs tier null and the off-ladder tag', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await env.planLaunch({ args: ['--route', 'claude:claude-sonnet-5-5:low'] });

  const launch = pending(env);
  assert.equal(launch['tier'], null);
  assert.deepEqual(launch['tags'], ['off-ladder']);
  assert.equal(launch['override'], true);
  assert.deepEqual(launch['route'], {
    harness: 'claude-code',
    model: 'claude-sonnet-5-5',
    effort: 'low',
  });

  const result = await env.runWrapper({ args: ['--prefill', '/implement 42'] });
  assert.equal(result.code, 0, result.output);
  const started = startedEvent(env);
  assert.equal(started['tier'], null);
  assert.deepEqual(started['tags'], ['off-ladder']);
  assert.equal((started['route'] as { effort: string }).effort, 'low');
  const harnessLaunch = env.logs('claude').find((call) => !call.argv.includes('--version'));
  assert.ok(harnessLaunch);
  assert.deepEqual(harnessLaunch.argv.slice(0, 4), [
    '--model',
    'claude-sonnet-5-5',
    '--effort',
    'low',
  ]);
});

test('the rule table picks every starting Tier and never Opus-high', async (t) => {
  const cases: Array<{
    name: string;
    labels: string[];
    tier: string;
    route: { harness: string; model: string; effort: string };
  }> = [
    {
      name: 'S, verifiable yes',
      labels: ['size:s', 'verifiable:yes'],
      tier: 'flash-high',
      route: { harness: 'dsh-tui', model: 'deepseek-flash', effort: 'high' },
    },
    {
      name: 'S, verifiable no',
      labels: ['size:s', 'verifiable:no'],
      tier: 'haiku-high',
      route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' },
    },
    {
      name: 'M, verifiable yes',
      labels: ['size:m', 'verifiable:yes'],
      tier: 'haiku-high',
      route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' },
    },
    {
      name: 'M, verifiable no',
      labels: ['size:m', 'verifiable:no'],
      tier: 'sonnet-high',
      route: { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' },
    },
    {
      name: 'L, verifiable yes',
      labels: ['size:l', 'verifiable:yes'],
      tier: 'sonnet-high',
      route: { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' },
    },
    {
      name: 'L, verifiable no',
      labels: ['size:l', 'verifiable:no'],
      tier: 'opus-medium',
      route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' },
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async () => {
      const env = createTestEnv();
      try {
        env.setIssue({ labels: item.labels.map((name) => ({ name })) });
        await env.planLaunch();
        const launch = pending(env);
        assert.equal(launch['tier'], item.tier);
        assert.notEqual(launch['tier'], 'opus-high');
        assert.deepEqual(launch['route'], item.route);
        assert.equal((launch['router'] as { source: string }).source, 'label');
        const create = orcaCreate(env);
        assert.ok(create);
        assert.equal(create.argv[create.argv.indexOf('--agent') + 1], item.route.harness === 'claude-code' ? 'claude' : 'dsh');
      } finally {
        env.cleanup();
      }
    });
  }
});

test('an unscored Ticket starts on the default Tier and is tagged unscored', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setIssue({ labels: [] });

  await env.planLaunch();

  const launch = pending(env);
  assert.equal(launch['tier'], 'sonnet-high');
  assert.deepEqual(launch['tags'], ['unscored']);
  assert.deepEqual(launch['router'], {
    size: null,
    verifiable: null,
    source: 'default',
    pick: {
      tier: 'sonnet-high',
      route: { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' },
    },
  });
});

test('a partial score flag is unscored but still records source flag', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setIssue({ labels: [] });

  await env.planLaunch({ args: ['--size', 'm'] });

  const launch = pending(env);
  assert.equal(launch['tier'], 'sonnet-high');
  assert.deepEqual(launch['tags'], ['unscored']);
  assert.equal((launch['router'] as { source: string }).source, 'flag');
  assert.equal((launch['router'] as { size: string }).size, 'M');
  assert.equal((launch['router'] as { verifiable: null }).verifiable, null);
});

test('cph start refuses bad input before writing a record or calling Orca', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const cases: Array<{ name: string; args: string[]; message: RegExp }> = [
    { name: 'no issue', args: [], message: /usage: cph start/ },
    { name: 'bad issue', args: ['forty-two'], message: /positive number/ },
    { name: 'bad kind', args: ['42', '--kind', 'grill'], message: /--kind must be implement or diagnose/ },
    { name: 'bad size', args: ['42', '--size', 'xl'], message: /--size must be s, m or l/ },
    { name: 'bad verifiable', args: ['42', '--verifiable', 'maybe'], message: /--verifiable must be yes or no/ },
    {
      name: 'tier and route',
      args: ['42', '--tier', 'haiku-high', '--route', 'claude:claude-haiku-5-5:high'],
      message: /either --tier or --route/,
    },
    { name: 'unknown Tier', args: ['42', '--tier', 'nope'], message: /no Tier "nope"/ },
    { name: 'malformed Route', args: ['42', '--route', 'claude-only'], message: /<harness>:<model>:<effort>/ },
  ];

  for (const item of cases) {
    await t.test(item.name, async () => {
      const result = await env.runCli(['start', ...item.args]);
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, item.message);
      assert.deepEqual(env.readPendingLaunches(), []);
      assert.equal(orcaCreate(env), undefined);
    });
  }
});

function pendingSpec(): Record<string, unknown> {
  return {
    title: 'Build the widget',
    bodySha256: hash('Build the widget.\n'),
    issueUpdatedAt: '2026-11-22T09:00:00Z',
  };
}

const HOUR = 60 * 60 * 1000;

/** A sample taken a minute ago whose 7d window is `usedPct` full and resets `resetInMs` from now. */
function sevenDaySample(env: TestEnv, usedPct: number, resetInMs: number): void {
  env.appendQuotaSample({
    at: new Date(Date.now() - 60_000).toISOString(),
    sevenDay: [usedPct, new Date(Date.now() + resetInMs).toISOString()],
  });
}

test('cph start on a Flash-high pick shows 7d Headroom and the reset, with a hint when both thresholds are met', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  sevenDaySample(env, 20, 10 * HOUR);

  const result = await env.runCli(['start', '42', '--size', 's', '--verifiable', 'yes']);

  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /flash-high/);
  assert.match(result.output, /7d Headroom 80% left, resets in 10h - consider a Claude Tier/);
});

test('cph start shows Headroom without a hint when the reset is far off or Headroom is low', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  sevenDaySample(env, 20, 100 * HOUR);
  const far = await env.runCli(['start', '42', '--size', 's', '--verifiable', 'yes']);
  assert.match(far.output, /7d Headroom 80% left, resets in 4d\n/);
  assert.doesNotMatch(far.output, /consider/);

  const lowEnv = createTestEnv();
  t.after(() => lowEnv.cleanup());
  sevenDaySample(lowEnv, 70, 10 * HOUR);
  const low = await lowEnv.runCli(['start', '42', '--size', 's', '--verifiable', 'yes']);
  assert.match(low.output, /7d Headroom 30% left, resets in 10h\n/);
  assert.doesNotMatch(low.output, /consider/);
});

test('cph start shows Headroom before the worktree is created, so a failed create still printed it', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  sevenDaySample(env, 20, 10 * HOUR);

  const result = await env.runCli(['start', '42', '--size', 's', '--verifiable', 'yes'], { env: { STUB_ORCA_CREATE_FAIL: '1' } });

  assert.notEqual(result.code, 0);
  assert.match(result.output, /7d Headroom 80% left, resets in 10h - consider a Claude Tier/);
});

test('cph start says nothing of Headroom unless both the pick and the Route launched are Flash-high', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  sevenDaySample(env, 20, 10 * HOUR);

  // A Claude pick overridden onto a dsh Route: the Router didn't pick Flash-high.
  const override = await env.runCli(['start', '42', '--route', 'dsh:deepseek-flash:max']);
  assert.equal(override.code, 0, override.output);
  assert.doesNotMatch(override.output, /Headroom/);

  // A Flash-high pick overridden onto a Claude Tier: that launch spends the quota anyway.
  const onClaude = await env.runCli(['start', '43', '--size', 's', '--verifiable', 'yes', '--tier', 'sonnet-high']);
  assert.equal(onClaude.code, 0, onClaude.output);
  assert.doesNotMatch(onClaude.output, /Headroom/);
});

test('cph start says nothing of Headroom for a Claude pick, or when no quota has been sampled', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  sevenDaySample(env, 20, 10 * HOUR);
  const claude = await env.runCli(['start', '42']); // M + verifiable -> haiku-high
  assert.doesNotMatch(claude.output, /Headroom/);

  const bare = createTestEnv();
  t.after(() => bare.cleanup());
  const noSample = await bare.runCli(['start', '42', '--size', 's', '--verifiable', 'yes']);
  assert.equal(noSample.code, 0, noSample.output);
  assert.doesNotMatch(noSample.output, /Headroom/);
});
