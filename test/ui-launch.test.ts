import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { createTestEnv, type StubCall, type TestEnv } from './helpers/harness.js';

const HAIKU = { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' };
const SONNET = { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' };
const FLASH = { harness: 'dsh-tui', model: 'deepseek-flash', effort: 'high' };

function withWidgetsProject(env: TestEnv): void {
  env.setRepos([
    {
      id: 'r1',
      displayName: 'widgets',
      path: '/projects/widgets',
      kind: 'git',
      gitRemoteIdentity: { canonicalKey: 'github.com/acme/widgets', remoteUrl: 'git@github.com:acme/widgets.git' },
    },
  ]);
}

function orcaCreate(env: TestEnv): StubCall | undefined {
  return env.logs('orca-ide').find((call) => call.argv[0] === 'worktree' && call.argv[1] === 'create');
}

function labelEdits(env: TestEnv): string[][] {
  return env
    .logs('gh')
    .filter((call) => call.argv[0] === 'issue' && call.argv[1] === 'edit')
    .map((call) => call.argv);
}

test('the pick API shows the Router pick from the labels, the Ladder and what is missing', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const ui = await env.startUi();
  const pick = await ui.getJson('api/pick?repo=acme/widgets&issue=42');

  assert.equal(pick.status, 200, JSON.stringify(pick.body));
  const body = pick.body as Record<string, unknown>;
  assert.deepEqual(body['score'], { size: 'M', verifiable: true, source: 'label', unscored: false });
  assert.deepEqual(body['missing'], { size: false, verifiable: false });
  assert.deepEqual(body['defaultTier'], { name: 'haiku-high', route: HAIKU });
  assert.deepEqual(
    (body['ladder'] as Array<{ name: string }>).map((tier) => tier.name),
    ['flash-high', 'haiku-high', 'sonnet-high', 'opus-medium', 'opus-high'],
  );
  assert.deepEqual((body['efforts'] as Record<string, string[]>)['dsh-tui'], ['off', 'low', 'high', 'max']);
});

test('the pick API takes missing scores from the page and stays unscored while one is blank', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setIssue({ labels: [{ name: 'ready-for-agent' }] });

  const ui = await env.startUi();
  const blank = (await ui.getJson('api/pick?repo=acme/widgets&issue=42')).body as Record<string, unknown>;
  assert.deepEqual(blank['missing'], { size: true, verifiable: true });
  assert.deepEqual(blank['score'], { size: null, verifiable: null, source: 'default', unscored: true });
  assert.deepEqual(blank['defaultTier'], { name: 'sonnet-high', route: SONNET });

  const half = (await ui.getJson('api/pick?repo=acme/widgets&issue=42&size=s')).body as Record<string, unknown>;
  assert.deepEqual(half['score'], { size: 'S', verifiable: null, source: 'flag', unscored: true });
  assert.equal((half['defaultTier'] as { name: string }).name, 'sonnet-high');

  const full = (await ui.getJson('api/pick?repo=acme/widgets&issue=42&size=s&verifiable=yes')).body as Record<string, unknown>;
  assert.deepEqual(full['score'], { size: 'S', verifiable: true, source: 'flag', unscored: false });
  assert.deepEqual(full['defaultTier'], { name: 'flash-high', route: FLASH });
  assert.deepEqual(full['missing'], { size: true, verifiable: true }, 'missing describes the issue, not the page');
});

test('the pick API refuses a bad repo, issue or score', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const ui = await env.startUi();
  for (const query of ['repo=--x&issue=42', 'repo=acme/widgets', 'repo=acme/widgets&issue=0', 'repo=acme/widgets&issue=42&size=xl', 'repo=acme/widgets&issue=42&verifiable=maybe']) {
    assert.equal((await ui.getJson(`api/pick?${query}`)).status, 400, query);
  }
});

test("the launch API starts implement on the Router pick in the project's Orca repo", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  withWidgetsProject(env);

  const ui = await env.startUi();
  const launched = await ui.postJson('api/launch', { repo: 'acme/widgets', issue: 42, kind: 'implement' });

  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  assert.deepEqual(launched.body, {
    key: 'acme/widgets#42',
    kind: 'implement',
    tier: 'haiku-high',
    route: HAIKU,
    tags: [],
    prompt: '/implement 42',
  });

  const [launch] = env.readPendingLaunches();
  assert.ok(launch, 'the planner wrote a pending-launch record');
  assert.equal(launch['kind'], 'implement');
  assert.equal(launch['prompt'], '/implement 42');
  assert.equal(launch['override'], false);

  assert.deepEqual(orcaCreate(env)?.argv, [
    'worktree',
    'create',
    '--repo',
    'id:r1',
    '--activate',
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
  assert.deepEqual(labelEdits(env), [], 'a fully labelled issue gets no label edits');
});

test('the launch API refuses implement in a Project with no commits, before any record or worktree', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const unborn = join(env.root, 'unborn');
  mkdirSync(unborn);
  execFileSync('git', ['init', '-b', 'main'], { cwd: unborn, stdio: 'ignore' });
  env.setRepos([
    { id: 'r1', displayName: 'widgets', path: unborn, kind: 'git', gitRemoteIdentity: { canonicalKey: 'github.com/acme/widgets' } },
  ]);

  const ui = await env.startUi();
  const refused = await ui.postJson('api/launch', { repo: 'acme/widgets', issue: 42, kind: 'implement' });
  await ui.stop();

  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /acme\/widgets has no commits yet: push a first commit, then retry\./);
  assert.equal(orcaCreate(env), undefined, 'Orca is never asked for a worktree');
  assert.deepEqual(env.readPendingLaunches(), []);
});

test('the launch API checks the Project Orca names, never this checkout, when the Project has no path', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const unborn = join(env.root, 'unborn');
  mkdirSync(unborn);
  execFileSync('git', ['init', '-b', 'main'], { cwd: unborn, stdio: 'ignore' });
  env.setRepos([
    { id: 'r1', displayName: 'widgets', kind: 'git', gitRemoteIdentity: { canonicalKey: 'github.com/acme/widgets' } },
  ]);

  const ui = await env.startUi({ cwd: unborn });
  const launched = await ui.postJson('api/launch', { repo: 'acme/widgets', issue: 42, kind: 'implement' });
  await ui.stop();

  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  assert.equal(orcaCreate(env)?.argv[3], 'id:r1');
});

test('the launch API refuses diagnose, saying where Diagnose went', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  withWidgetsProject(env);

  const ui = await env.startUi();
  const refused = await ui.postJson('api/launch', { repo: 'acme/widgets', issue: 42, kind: 'diagnose' });

  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match((refused.body as { error: string }).error, /diagnose is no longer a Build kind: it is a Planning session/);
  assert.deepEqual(env.readPendingLaunches(), []);
  assert.equal(orcaCreate(env), undefined);
});

test('choosing another Tier logs the override and keeps the Router pick', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  withWidgetsProject(env);

  const ui = await env.startUi();
  const launched = await ui.postJson('api/launch', { repo: 'acme/widgets', issue: 42, kind: 'implement', tier: 'opus-medium' });

  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  const [launch] = env.readPendingLaunches();
  assert.equal(launch!['tier'], 'opus-medium');
  assert.deepEqual(launch!['tags'], ['override']);
  assert.equal(launch!['override'], true);
  assert.deepEqual((launch!['router'] as { pick: unknown }).pick, { tier: 'haiku-high', route: HAIKU });
});

test('an Off-Ladder Route takes a harness, model and effort and asks Orca for that agent', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  withWidgetsProject(env);

  const ui = await env.startUi();
  const route = { harness: 'dsh-tui', model: 'deepseek-flash', effort: 'max' };
  const launched = await ui.postJson('api/launch', { repo: 'acme/widgets', issue: 42, kind: 'implement', route });

  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  const [launch] = env.readPendingLaunches();
  assert.equal(launch!['tier'], null);
  assert.deepEqual(launch!['route'], route);
  assert.deepEqual(launch!['tags'], ['off-ladder']);
  assert.deepEqual((launch!['router'] as { pick: unknown }).pick, { tier: 'haiku-high', route: HAIKU });
  const argv = orcaCreate(env)?.argv ?? [];
  assert.equal(argv[argv.indexOf('--agent') + 1], 'dsh');
});

test('scores entered for missing labels are recorded as flag and written back as labels', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  withWidgetsProject(env);
  env.setIssue({ labels: [{ name: 'ready-for-agent' }] });

  const ui = await env.startUi();
  const launched = await ui.postJson('api/launch', { repo: 'acme/widgets', issue: 42, kind: 'implement', size: 'S', verifiable: false });

  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  const [launch] = env.readPendingLaunches();
  assert.equal(launch!['tier'], 'haiku-high');
  assert.deepEqual(launch!['tags'], []);
  const router = launch!['router'] as Record<string, unknown>;
  assert.equal(router['source'], 'flag');
  assert.equal(router['size'], 'S');
  assert.equal(router['verifiable'], false);
  assert.deepEqual(labelEdits(env), [['issue', 'edit', '42', '--repo', 'acme/widgets', '--add-label', 'size:s,verifiable:no']]);
  // A repo that has never had score labels gets them, so write-back never blocks a launch.
  assert.deepEqual(
    env.logs('gh').filter((call) => call.argv[0] === 'label').map((call) => call.argv),
    [
      ['label', 'create', 'size:s', '--repo', 'acme/widgets'],
      ['label', 'create', 'verifiable:no', '--repo', 'acme/widgets'],
    ],
  );
});

test('only the missing label is written back', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  withWidgetsProject(env);
  env.setIssue({ labels: [{ name: 'size:l' }] });

  const ui = await env.startUi({ env: { STUB_GH_LABELS_EXIST: '1' } });
  const launched = await ui.postJson('api/launch', { repo: 'acme/widgets', issue: 42, kind: 'implement', verifiable: true });

  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  assert.equal(env.readPendingLaunches()[0]!['tier'], 'sonnet-high');
  assert.deepEqual(labelEdits(env), [['issue', 'edit', '42', '--repo', 'acme/widgets', '--add-label', 'verifiable:yes']]);
});

test('a score left blank launches on Sonnet-high tagged unscored, with nothing written back', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  withWidgetsProject(env);
  env.setIssue({ labels: [{ name: 'ready-for-agent' }] });

  const ui = await env.startUi();
  const launched = await ui.postJson('api/launch', { repo: 'acme/widgets', issue: 42, kind: 'implement', size: null, verifiable: null });

  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  assert.deepEqual(launched.body, {
    key: 'acme/widgets#42',
    kind: 'implement',
    tier: 'sonnet-high',
    route: SONNET,
    tags: ['unscored'],
    prompt: '/implement 42',
  });
  assert.deepEqual(labelEdits(env), []);
});

test('a failed label write stops the launch before any record or worktree', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  withWidgetsProject(env);
  env.setIssue({ labels: [{ name: 'ready-for-agent' }] });

  const ui = await env.startUi({ env: { STUB_GH_EDIT_FAIL: '1' } });
  const launched = await ui.postJson('api/launch', { repo: 'acme/widgets', issue: 42, kind: 'implement', size: 'm' });

  assert.equal(launched.status, 502);
  assert.match((launched.body as { error: string }).error, /size:m/);
  assert.deepEqual(env.readPendingLaunches(), []);
  assert.equal(orcaCreate(env), undefined);
});

test('the launch API refuses bad launches, foreign pages and non-JSON posts', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  withWidgetsProject(env);

  const ui = await env.startUi();
  const base = { repo: 'acme/widgets', issue: 42, kind: 'implement' };
  for (const body of [
    { ...base, kind: 'grill' },
    { ...base, issue: '42' },
    { ...base, repo: 'acme/elsewhere' },
    { ...base, tier: 'nope' },
    { ...base, route: { harness: 'claude-code', model: 'opus', effort: 'high' } },
    { ...base, tier: 'opus-high', route: { harness: 'dsh-tui', model: 'deepseek-flash', effort: 'max' } },
    { ...base, size: 'xl' },
    { ...base, verifiable: 'yes' },
  ]) {
    assert.equal((await ui.postJson('api/launch', body)).status, 400, JSON.stringify(body));
  }

  const post = (headers: Record<string, string>) =>
    fetch(new URL('api/launch', ui.url), { method: 'POST', headers, body: JSON.stringify(base) }).then((response) => response.status);
  assert.equal(await post({ 'content-type': 'text/plain' }), 415);
  assert.equal(await post({ 'content-type': 'application/json', origin: 'https://evil.example' }), 403);
  assert.equal((await ui.postJson('api/nothing', base)).status, 404);

  assert.deepEqual(env.readPendingLaunches(), []);
  assert.equal(orcaCreate(env), undefined);
});

test('after an abandon with Blame = spec, the pick API starts on the carried Tier and so does the launch', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  withWidgetsProject(env);
  env.appendEvent({
    v: 1,
    id: 'evt_started',
    ts: '2026-11-22T09:30:00Z',
    type: 'attempt.started',
    attempt: 'att_one',
    phase: 'build',
    kind: 'implement',
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    worktree: env.worktree,
    tier: 'sonnet-high',
    route: { ...SONNET, harnessVersion: null },
  });
  env.appendEvent({
    v: 1,
    id: 'evt_ended',
    ts: '2026-11-22T10:00:00Z',
    type: 'attempt.ended',
    attempt: 'att_one',
    via: 'cph abandon',
    reason: 'abandoned',
    blame: 'spec',
  });

  const ui = await env.startUi();
  const pick = (await ui.getJson('api/pick?repo=acme/widgets&issue=42')).body as Record<string, unknown>;
  assert.deepEqual(pick['defaultTier'], { name: 'sonnet-high', route: SONNET });

  const launched = await ui.postJson('api/launch', { repo: 'acme/widgets', issue: 42, kind: 'implement' });
  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  const [launch] = env.readPendingLaunches();
  assert.equal(launch!['tier'], 'sonnet-high');
  assert.equal(launch!['override'], false);
});

test('the pick API gives 7d Headroom and the reset when the pick is Flash-high, and nothing for a Claude pick', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const resetsAt = new Date(Date.now() + 10 * 60 * 60 * 1000).toISOString();
  env.appendQuotaSample({ at: new Date(Date.now() - 60_000).toISOString(), sevenDay: [20, resetsAt] });

  const ui = await env.startUi();
  const flash = (await ui.getJson('api/pick?repo=acme/widgets&issue=42&size=s&verifiable=yes')).body as Record<string, any>;
  const claude = (await ui.getJson('api/pick?repo=acme/widgets&issue=42')).body as Record<string, any>;

  assert.equal(flash['defaultTier'].name, 'flash-high');
  assert.equal(flash['headroom'].hint, true);
  assert.deepEqual({ ...flash['headroom'].sevenDay, hoursToReset: Math.round(flash['headroom'].sevenDay.hoursToReset) }, {
    usedPct: 20,
    headroomPct: 80,
    resetsAt,
    hoursToReset: 10,
  });
  assert.equal(claude['headroom'], null);
});

test('the pick API leaves the hint off when the thresholds are not met', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  // Plenty left, but the reset is days away.
  env.appendQuotaSample({
    at: new Date(Date.now() - 60_000).toISOString(),
    sevenDay: [20, new Date(Date.now() + 100 * 60 * 60 * 1000).toISOString()],
  });

  const ui = await env.startUi();
  const flash = (await ui.getJson('api/pick?repo=acme/widgets&issue=42&size=s&verifiable=yes')).body as Record<string, any>;

  assert.equal(flash['headroom'].hint, false);
  assert.equal(flash['headroom'].sevenDay.headroomPct, 80);
});
