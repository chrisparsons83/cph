import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { createTestEnv, type StubCall, type TestEnv } from './helpers/harness.js';

const PLANNING = { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' };

function orcaCalls(env: TestEnv, command: string, sub: string): StubCall[] {
  return env.logs('orca-ide').filter((call) => call.argv[0] === command && call.argv[1] === sub);
}

/** One Orca repo for acme/widgets whose main worktree is the test worktree. */
function addProject(env: TestEnv): void {
  env.setRepos([
    {
      id: 'repo-1',
      path: env.worktree,
      displayName: 'widgets',
      gitRemoteIdentity: { canonicalKey: 'github.com/acme/widgets' },
    },
  ]);
}

async function launchPlanning(env: TestEnv, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const ui = await env.startUi();
  const launched = await ui.postJson('api/planning', body);
  await ui.stop();
  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  return launched.body as Record<string, unknown>;
}

test('the Triage queue button opens /triage in the project\'s main worktree on the Planning Route', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);

  const result = await launchPlanning(env, { button: 'triage', repo: 'acme/widgets' });

  assert.deepEqual(result, { kind: 'triage', repo: 'acme/widgets', issue: null, route: PLANNING, prompt: '/triage' });
  assert.deepEqual(orcaCalls(env, 'worktree', 'create'), [], 'Triage never creates a worktree');
  assert.deepEqual(orcaCalls(env, 'agent', 'launch').map((call) => call.argv), [
    [
      'agent',
      'launch',
      '--agent',
      'claude',
      '--worktree',
      `path:${env.worktree}`,
      '--surface',
      'terminal',
      '--prompt',
      '/triage',
      '--focus',
    ],
  ]);
  const [pending] = env.readPendingLaunches();
  assert.equal(pending?.['kind'], 'triage');
  assert.equal(pending?.['issue'], null);
  assert.deepEqual(pending?.['route'], PLANNING);
  assert.equal(pending?.['key'], `worktree:${env.worktree}`);
});

test('the Triage button on an issue opens /triage N in the main worktree', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);

  const result = await launchPlanning(env, { button: 'triage', repo: 'acme/widgets', issue: 7 });

  assert.equal(result['prompt'], '/triage 7');
  assert.equal(result['issue'], 7);
  const argv = orcaCalls(env, 'agent', 'launch')[0]?.argv ?? [];
  assert.equal(argv[argv.indexOf('--prompt') + 1], '/triage 7');
  assert.equal(env.readPendingLaunches()[0]?.['issue'], 7);
});

function claudeLaunches(env: TestEnv): StubCall[] {
  return env.logs('claude').filter((call) => !call.argv.includes('--version'));
}

test('the wrapper records a Planning session, runs the Planning Route and ends it on exit with no end menu', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);
  // The main worktree has no linked issue.
  env.setWorktree({ linkedIssue: null });
  env.appendQuotaSample({ at: new Date(Date.now() - 60_000).toISOString(), sevenDay: [40, '2099-01-01T00:00:00Z'] });
  await launchPlanning(env, { button: 'triage', repo: 'acme/widgets', issue: 7 });

  const result = await env.runWrapper({ args: ['--prefill', '/triage 7'], endMenuKeys: [] });

  assert.equal(result.code, 0, result.output);
  assert.doesNotMatch(result.output, /\[d\]one/, 'a Planning session shows no end menu');
  const started = env.events().filter((event) => event['type'] === 'session.started');
  assert.equal(started.length, 1);
  const session = started[0]!;
  assert.match(String(session['session']), /^ses_/);
  assert.equal(session['kind'], 'triage');
  assert.deepEqual(session['project'], { repo: 'acme/widgets' });
  assert.equal(session['issue'], 7);
  assert.equal(session['worktree'], env.worktree);
  assert.deepEqual(session['route'], { ...PLANNING, harnessVersion: '2.1.328' });
  assert.equal((session['prompt'] as { sha256: string }).sha256.length, 64);
  assert.equal(env.readBlob((session['prompt'] as { sha256: string }).sha256), '/triage 7');
  const launch = session['launch'] as Record<string, unknown>;
  assert.equal(launch['via'], 'orca-wrapper');
  assert.equal(typeof launch['sessionId'], 'string');
  assert.equal((session['headroomAtStart'] as { sevenDay: { usedPct: number } }).sevenDay.usedPct, 40);
  assert.equal(env.events().filter((event) => event['type'] === 'attempt.started').length, 0, 'a Planning session is not an Attempt');

  const argv = claudeLaunches(env)[0]?.argv ?? [];
  assert.equal(argv[argv.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.equal(argv[argv.indexOf('--effort') + 1], 'medium');
  assert.equal(argv[argv.indexOf('--prefill') + 1], '/triage 7');

  const ended = env.events().filter((event) => event['type'] === 'session.ended');
  assert.deepEqual(
    ended.map((event) => ({ session: event['session'], via: event['via'], exitCode: event['exitCode'] })),
    [{ session: session['session'], via: 'exit', exitCode: 0 }],
  );
  assert.deepEqual(env.readPendingLaunches(), [], 'the session consumed its record');
});

test('closing a Planning session\'s tab records its end with via sighup', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);
  env.setWorktree({ linkedIssue: null });
  await launchPlanning(env, { button: 'triage', repo: 'acme/widgets' });

  const running = env.startWrapper({ args: ['--prefill', '/triage'], env: { STUB_CLAUDE_HANG: '1' } });
  await running.waitFor(/claude stub running/);
  running.signal('SIGHUP');
  const result = await running.exited;

  assert.equal(result.code, 129, result.output);
  const session = env.events().find((event) => event['type'] === 'session.started');
  assert.equal(session?.['headroomAtStart'], null, 'no quota sampled yet');
  const ended = env.events().filter((event) => event['type'] === 'session.ended');
  assert.deepEqual(
    ended.map((event) => ({ session: event['session'], via: event['via'] })),
    [{ session: session?.['session'], via: 'sighup' }],
  );
});

test('the Grill button on a wayfinder ticket starts /wayfinder <map> <ticket> in a fresh worktree for the ticket', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);

  const result = await launchPlanning(env, { button: 'grill', repo: 'acme/widgets', map: 1, issue: 5 });

  assert.deepEqual(result, { kind: 'grill', repo: 'acme/widgets', issue: 5, route: PLANNING, prompt: '/wayfinder 1 5' });
  assert.deepEqual(orcaCalls(env, 'agent', 'launch'), []);
  assert.deepEqual(orcaCalls(env, 'worktree', 'create').map((call) => call.argv), [
    [
      'worktree',
      'create',
      '--repo',
      'id:repo-1',
      '--activate',
      '--no-parent',
      '--name',
      'grill-5',
      '--issue',
      '5',
      '--agent',
      'claude',
      '--surface',
      'terminal',
      '--prompt',
      '/wayfinder 1 5',
    ],
  ]);
  const [pending] = env.readPendingLaunches();
  assert.equal(pending?.['kind'], 'grill');
  assert.equal(pending?.['key'], 'acme/widgets#5');
});

test('the wrapper runs a Grill on a wayfinder ticket as a Planning session, never an Attempt', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);
  env.setWorktree({ linkedIssue: 5 });
  await launchPlanning(env, { button: 'grill', repo: 'acme/widgets', map: 1, issue: 5 });

  const result = await env.runWrapper({ args: ['--prefill', '/wayfinder 1 5'], endMenuKeys: [] });

  assert.equal(result.code, 0, result.output);
  assert.doesNotMatch(result.output, /\[d\]one/);
  const session = env.events().find((event) => event['type'] === 'session.started');
  assert.equal(session?.['kind'], 'grill');
  assert.equal(session?.['issue'], 5);
  assert.deepEqual(env.events().filter((event) => String(event['type']).startsWith('attempt.')), []);
  assert.deepEqual(
    env.events().filter((event) => event['type'] === 'session.ended').map((event) => event['via']),
    ['exit'],
  );
});

test('the wrapper runs a Send to wayfinder as a Planning session, never an Attempt', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);
  env.setWorktree({ linkedIssue: 5 });
  const { prompt } = await launchPlanning(env, { button: 'wayfinder', repo: 'acme/widgets', issue: 5 });

  const result = await env.runWrapper({ args: ['--prefill', String(prompt)], endMenuKeys: [] });

  assert.equal(result.code, 0, result.output);
  assert.doesNotMatch(result.output, /\[d\]one/);
  const session = env.events().find((event) => event['type'] === 'session.started');
  assert.equal(session?.['kind'], 'wayfinder');
  assert.equal(session?.['issue'], 5);
  assert.deepEqual(env.events().filter((event) => String(event['type']).startsWith('attempt.')), []);
});

test('Planning launches the page can\'t start are refused and leave no record', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);

  const ui = await env.startUi();
  for (const body of [
    { button: 'nope', repo: 'acme/widgets' },
    { button: 'new-idea', repo: 'acme/widgets' },
    { button: 'triage', repo: 'acme/elsewhere' },
    { button: 'grill', repo: 'acme/widgets', issue: 5 },
    { button: 'grill', repo: 'acme/widgets', map: 1 },
    { button: 'triage', repo: 'acme/widgets', issue: 'seven' },
  ]) {
    const result = await ui.postJson('api/planning', body);
    assert.equal(result.status, 400, JSON.stringify(body));
  }
  assert.deepEqual(env.readPendingLaunches(), []);
  assert.deepEqual(env.logs('orca-ide').filter((call) => call.argv[0] !== 'repo'), []);
});

test('a Grill is refused while a launch for its ticket still waits for its tab', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);
  await launchPlanning(env, { button: 'grill', repo: 'acme/widgets', map: 1, issue: 5 });

  const ui = await env.startUi();
  const again = await ui.postJson('api/planning', { button: 'grill', repo: 'acme/widgets', map: 1, issue: 5 });
  await ui.stop();

  assert.equal(again.status, 400, JSON.stringify(again.body));
  assert.equal(orcaCalls(env, 'worktree', 'create').length, 1, 'Orca is not asked twice');
  assert.equal(env.readPendingLaunches().length, 1, 'the first record is kept');
});

test('the Planning Grill button starts /grill-with-docs N in a fresh worktree linked to the issue', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);

  const result = await launchPlanning(env, { button: 'grill-issue', repo: 'acme/widgets', issue: 7 });

  assert.deepEqual(result, { kind: 'grill', repo: 'acme/widgets', issue: 7, route: PLANNING, prompt: '/grill-with-docs 7' });
  assert.deepEqual(orcaCalls(env, 'worktree', 'create').map((call) => call.argv), [
    [
      'worktree',
      'create',
      '--repo',
      'id:repo-1',
      '--activate',
      '--no-parent',
      '--name',
      'grill-7',
      '--issue',
      '7',
      '--agent',
      'claude',
      '--surface',
      'terminal',
      '--prompt',
      '/grill-with-docs 7',
    ],
  ]);
  const [pending] = env.readPendingLaunches();
  assert.equal(pending?.['kind'], 'grill');
  assert.equal(pending?.['issue'], 7);
  assert.equal(pending?.['key'], 'acme/widgets#7');
});

test('the Diagnose button starts /diagnose-to-ticket N on the Planning Route in a fresh worktree linked to the issue', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);

  const result = await launchPlanning(env, { button: 'diagnose', repo: 'acme/widgets', issue: 7 });

  assert.deepEqual(result, { kind: 'diagnose', repo: 'acme/widgets', issue: 7, route: PLANNING, prompt: '/diagnose-to-ticket 7' });
  assert.deepEqual(orcaCalls(env, 'worktree', 'create').map((call) => call.argv), [
    [
      'worktree',
      'create',
      '--repo',
      'id:repo-1',
      '--activate',
      '--no-parent',
      '--name',
      'diagnose-7',
      '--issue',
      '7',
      '--agent',
      'claude',
      '--surface',
      'terminal',
      '--prompt',
      '/diagnose-to-ticket 7',
    ],
  ]);
  const [pending] = env.readPendingLaunches();
  assert.equal(pending?.['kind'], 'diagnose');
  assert.equal(pending?.['key'], 'acme/widgets#7');
});

test('the wrapper runs a Diagnose as a Planning session, never an Attempt, and the board names it open', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);
  env.setIssues([
    {
      number: 42,
      title: 'Knob falls off',
      url: 'https://github.com/acme/widgets/issues/42',
      labels: [{ name: 'needs-triage' }],
      blockedBy: { nodes: [], totalCount: 0 },
    },
  ]);
  await launchPlanning(env, { button: 'diagnose', repo: 'acme/widgets', issue: 42 });

  const session = env.startWrapper({ args: ['--prefill', '/diagnose-to-ticket 42'], env: { STUB_CLAUDE_HANG: '1' } });
  await session.waitFor(/claude stub running/);
  const ui = await env.startUi();
  const board = (await ui.getJson('api/board?repo=acme/widgets')).body as { tickets: Array<{ session: string | null }> };
  await ui.stop();
  session.signal('SIGHUP');
  await session.exited;

  assert.equal(board.tickets[0]?.session, 'diagnose');
  const types = env.events().map((event) => event['type']);
  assert.ok(!types.includes('attempt.started'), types.join(', '));
  const started = env.events().find((event) => event['type'] === 'session.started');
  assert.equal(started?.['kind'], 'diagnose');
  assert.deepEqual(started?.['route'], { ...PLANNING, harnessVersion: '2.1.328' });
});

test('the Send to wayfinder button charts the issue as a new map in a fresh worktree linked to it, and cph itself changes nothing', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);

  const result = await launchPlanning(env, { button: 'wayfinder', repo: 'acme/widgets', issue: 7 });

  const prompt = String(result['prompt']);
  assert.notEqual(prompt, '/wayfinder 7', 'a bare number tells the skill to work through an existing map');
  assert.match(prompt, /^\/wayfinder /);
  assert.match(prompt, /chart a new map from #7/i);
  assert.match(prompt, /#7 itself becoming the map/i);
  assert.match(prompt, /wayfinder:map/);
  assert.match(prompt, /needs-triage/);
  assert.match(prompt, /Notes/);
  assert.deepEqual(
    { ...result, prompt: null },
    { kind: 'wayfinder', repo: 'acme/widgets', issue: 7, route: PLANNING, prompt: null },
  );
  assert.deepEqual(orcaCalls(env, 'worktree', 'create').map((call) => call.argv), [
    [
      'worktree',
      'create',
      '--repo',
      'id:repo-1',
      '--activate',
      '--no-parent',
      '--name',
      'wayfinder-7',
      '--issue',
      '7',
      '--agent',
      'claude',
      '--surface',
      'terminal',
      '--prompt',
      prompt,
    ],
  ]);
  const [pending] = env.readPendingLaunches();
  assert.equal(pending?.['kind'], 'wayfinder');
  assert.equal(pending?.['issue'], 7);
  assert.equal(pending?.['prompt'], prompt);
  assert.equal(pending?.['key'], 'acme/widgets#7');
  assert.deepEqual(env.logs('gh').filter((call) => call.argv.some((arg) => arg === 'edit' || arg === 'issue')), [], 'no label or body is written');
});

/** Points acme/widgets' main worktree at a fresh git repo with no commits (an unborn `main`). */
function addProjectWithNoCommits(env: TestEnv): string {
  const path = join(env.root, 'unborn');
  mkdirSync(path);
  execFileSync('git', ['init', '-b', 'main'], { cwd: path, stdio: 'ignore' });
  env.setRepos([
    { id: 'repo-1', path, displayName: 'widgets', gitRemoteIdentity: { canonicalKey: 'github.com/acme/widgets' } },
  ]);
  return path;
}

test('in a Project with no commits, every Planning launch that would create a worktree is refused before Orca is called', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProjectWithNoCommits(env);

  const ui = await env.startUi();
  for (const body of [
    { button: 'grill', repo: 'acme/widgets', map: 1, issue: 5 },
    { button: 'grill-issue', repo: 'acme/widgets', issue: 7 },
    { button: 'diagnose', repo: 'acme/widgets', issue: 7 },
    { button: 'wayfinder', repo: 'acme/widgets', issue: 7 },
  ]) {
    const result = await ui.postJson('api/planning', body);
    assert.equal(result.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(result.body)}`);
    assert.match(
      JSON.stringify(result.body),
      /acme\/widgets has no commits yet: push a first commit, then retry\./,
      JSON.stringify(body),
    );
  }
  await ui.stop();
  assert.deepEqual(env.logs('orca-ide').filter((call) => call.argv[0] !== 'repo'), [], 'Orca is never asked to launch');
  assert.deepEqual(env.readPendingLaunches(), []);
});

test('Triage still launches in a Project with no commits, since it creates no worktree', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const path = addProjectWithNoCommits(env);

  const result = await launchPlanning(env, { button: 'triage', repo: 'acme/widgets', issue: 7 });

  assert.equal(result['prompt'], '/triage 7');
  const argv = orcaCalls(env, 'agent', 'launch')[0]?.argv ?? [];
  assert.equal(argv[argv.indexOf('--worktree') + 1], `path:${path}`);
});

test('a second Plan action is refused while a Planning session is open for the Ticket', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);
  startSession(env, 'ses_open', at(0), { kind: 'triage', issue: 7 });

  const ui = await env.startUi();
  for (const body of [
    { button: 'triage', repo: 'acme/widgets', issue: 7 },
    { button: 'grill-issue', repo: 'acme/widgets', issue: 7 },
    { button: 'wayfinder', repo: 'acme/widgets', issue: 7 },
  ]) {
    const result = await ui.postJson('api/planning', body);
    assert.equal(result.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(result.body)}`);
  }
  await ui.stop();
  assert.deepEqual(orcaCalls(env, 'worktree', 'create'), []);
  assert.deepEqual(env.readPendingLaunches(), []);

  // Once the session ends the same Ticket can be planned again.
  append(env, 'session.ended', at(30), { session: 'ses_open', via: 'exit', exitCode: 0 });
  const again = await launchPlanning(env, { button: 'wayfinder', repo: 'acme/widgets', issue: 7 });
  assert.equal(again['kind'], 'wayfinder');
});

test('a second Plan action is refused while any launch for the Ticket waits for its tab', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);
  await launchPlanning(env, { button: 'triage', repo: 'acme/widgets', issue: 7 });

  const ui = await env.startUi();
  const again = await ui.postJson('api/planning', { button: 'grill-issue', repo: 'acme/widgets', issue: 7 });
  await ui.stop();

  assert.equal(again.status, 400, JSON.stringify(again.body));
  assert.equal(orcaCalls(env, 'worktree', 'create').length, 0, 'Orca is not asked for a worktree');
  assert.equal(env.readPendingLaunches().length, 1, 'the first record is kept');
});

const T0 = Date.parse('2026-11-20T10:05:00.000Z');
function at(minutes: number): string {
  return new Date(T0 + minutes * 60 * 1000).toISOString();
}

let seq = 0;
function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_${seq}`, ts, type, ...body });
}

/** The Claude session ID the wrapper pinned for a Planning session in these fixtures. */
function claudeSession(session: string): string {
  return `claude-${session}`;
}

/** A Planning session as an earlier wrapper run would have logged it. */
function startSession(env: TestEnv, session: string, ts: string, patch: Record<string, unknown> = {}): void {
  append(env, 'session.started', ts, {
    session,
    kind: 'grill',
    project: { repo: 'acme/widgets' },
    issue: null,
    worktree: env.worktree,
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: claudeSession(session), claudeConfigDir: env.claudeConfig },
    route: { ...PLANNING, harnessVersion: '2.1.328' },
    prompt: { sha256: 'a'.repeat(64) },
    headroomAtStart: null,
    ...patch,
  });
}

function sessionSnapshots(env: TestEnv, session: string): Array<Record<string, unknown>> {
  return env.events().filter((event) => event['type'] === 'session.observed' && event['session'] === session);
}

test('cph collect writes a session.observed snapshot from the session\'s own transcript, with no commits, PR or Route drift', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  startSession(env, 'ses_1', at(0));
  append(env, 'session.ended', at(30), { session: 'ses_1', via: 'exit', exitCode: 0 });
  // A later session in the same worktree ends this one's window.
  startSession(env, 'ses_2', at(60), { kind: 'triage' });
  env.appendQuotaSample({ at: at(0), sevenDay: [10, '2099-01-01T00:00:00Z'] });
  env.appendQuotaSample({ at: at(4), sevenDay: [12, '2099-01-01T00:00:00Z'] });

  new SessionFixture(env.claudeConfig, env.worktree, claudeSession('ses_1'))
    .human(at(1), '/grill-with-docs')
    .assistant(at(2), 'claude-opus-5-5', 'medium', { input: 100, output: 50 })
    .human(at(3), 'yes, the second option')
    .assistant(at(4), 'claude-opus-5-5', 'medium', { input: 200, output: 70 })
    .costState(1.25)
    .write();
  // A Claude session started by hand in the same worktree, inside ses_1's window, is not ses_1's.
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(10), 'what does this function do?')
    .assistant(at(11), 'claude-opus-5-5', 'medium', { input: 9000, output: 900 })
    .costState(4)
    .write();
  new SessionFixture(env.claudeConfig, env.worktree, claudeSession('ses_2'))
    .human(at(61), '/triage')
    .assistant(at(62), 'claude-opus-5-5', 'medium', { input: 5, output: 5 })
    .write();

  const result = await env.runCli(['collect']);
  assert.equal(result.code, 0, result.output);

  const [snapshot] = sessionSnapshots(env, 'ses_1');
  assert.ok(snapshot, 'ses_1 was collected');
  assert.equal(snapshot['humanTurns'], 2);
  assert.equal(snapshot['startedAt'], at(1));
  assert.equal(snapshot['lastActivityAt'], at(4));
  assert.equal(snapshot['notionalCostUSD'], 1.25);
  const tokens = snapshot['tokens'] as Array<{ inputMiss: number; output: number }>;
  assert.equal(tokens.reduce((sum, bucket) => sum + bucket.inputMiss + bucket.output, 0), 420);
  assert.equal((snapshot['transcripts'] as unknown[]).length, 1, 'neither the hand-run nor the later session\'s transcript is this one\'s');
  const quota = snapshot['quota'] as { sevenDay: { startPct: number; endPct: number } };
  assert.equal(quota.sevenDay.endPct - quota.sevenDay.startPct, 2);
  for (const field of ['commits', 'pr', 'routeDrift']) {
    assert.ok(!(field in snapshot), `no ${field}`);
  }
  assert.equal(env.events().filter((event) => event['type'] === 'attempt.observed').length, 0);
});

test('a Planning session is Settled once ended and collected, and is not collected again', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  startSession(env, 'ses_open', at(0), { worktree: `${env.worktree}-open` });
  startSession(env, 'ses_done', at(0));
  append(env, 'session.ended', at(10), { session: 'ses_done', via: 'sighup', exitCode: null });
  const fixture = new SessionFixture(env.claudeConfig, env.worktree, claudeSession('ses_done')).human(at(1), '/grill-with-docs');
  fixture.write();

  assert.equal((await env.runCli(['collect'])).code, 0);
  assert.equal(sessionSnapshots(env, 'ses_done').length, 1);
  assert.equal(sessionSnapshots(env, 'ses_open').length, 1, 'an open session is collected too');

  // More activity after it Settled is not collected.
  fixture.human(at(5), 'one more thing').write();
  assert.equal((await env.runCli(['collect'])).code, 0);
  assert.equal(sessionSnapshots(env, 'ses_done').length, 1);

  // `--all` re-collects it.
  assert.equal((await env.runCli(['collect', '--all'])).code, 0);
  assert.equal(sessionSnapshots(env, 'ses_done').length, 2);
});

test('the wrapper collects a Planning session as soon as its Harness exits', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addProject(env);
  env.setWorktree({ linkedIssue: null });
  await launchPlanning(env, { button: 'triage', repo: 'acme/widgets' });

  const result = await env.runWrapper({ args: ['--prefill', '/triage'], endMenuKeys: [] });

  assert.equal(result.code, 0, result.output);
  const session = env.events().find((event) => event['type'] === 'session.started');
  assert.equal(sessionSnapshots(env, String(session?.['session'])).length, 1);
});

function ago(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function observeSession(env: TestEnv, session: string, ts: string, patch: Record<string, unknown>): void {
  append(env, 'session.observed', ts, {
    session,
    transcripts: [{ path: '/x.jsonl', sha256: 'b'.repeat(64), copiedTo: 'blobs/x', subagent: false }],
    humanTurns: 9,
    followUpTurns: 8,
    tokens: [],
    notionalCostUSD: 0,
    quota: null,
    ...patch,
  });
}

test('cph report has a Planning line, and Planning sessions never reach Grades, Tier rows or Needs you', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const bucket = (inputMiss: number, output: number) => ({ hour: '2026-11-20T10:00:00Z', model: 'claude-opus-5-5', inputMiss, inputHit: 0, cacheWrite: 0, output });
  const sevenDay = (startPct: number, endPct: number) => ({ sevenDay: { startPct, endPct, rolledOver: false } });

  startSession(env, 'ses_grill', ago(2), { worktree: '/w/grill' });
  append(env, 'session.ended', ago(2), { session: 'ses_grill', via: 'exit', exitCode: 0 });
  observeSession(env, 'ses_grill', ago(1.9), { tokens: [bucket(1000, 500)], notionalCostUSD: 2.5, quota: sevenDay(10, 13) });
  startSession(env, 'ses_triage', ago(1), { kind: 'triage', issue: 7, worktree: '/w/main' });
  append(env, 'session.ended', ago(1), { session: 'ses_triage', via: 'sighup', exitCode: null });
  observeSession(env, 'ses_triage', ago(0.9), { tokens: [bucket(200, 300)], notionalCostUSD: 0.5, quota: sevenDay(13, 14) });
  startSession(env, 'ses_grill_2', ago(0.5), { worktree: '/w/grill-2' });
  // Outside the window.
  startSession(env, 'ses_old', ago(10), { worktree: '/w/old' });

  const json = await env.runCli(['report', '--json']);
  assert.equal(json.code, 0, json.output);
  const report = JSON.parse(json.output) as {
    planning: unknown;
    tiers: Array<{ attempts: number }>;
    offLadder: unknown[];
    needsYou: unknown[];
    ungraded: number;
  };
  assert.deepEqual(report.planning, {
    sessions: 3,
    byKind: { grill: 2, triage: 1, wayfinder: 0, diagnose: 0 },
    tokens: 2000,
    notionalCostUSD: 3,
    sevenDayPct: 4,
  });
  assert.equal(report.tiers.reduce((sum, row) => sum + row.attempts, 0), 0, 'no Tier row counts a session');
  assert.deepEqual(report.offLadder, []);
  assert.deepEqual(report.needsYou, []);
  assert.equal(report.ungraded, 0);

  const text = await env.runCli(['report']);
  assert.match(text.output, /Planning: 3 sessions \(2 grill, 1 triage\) · 2,000 tokens · ~7d quota 4\.0% · ~\$3\.00 notional/);
});
