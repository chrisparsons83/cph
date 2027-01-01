import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { readHandoff } from '../src/commits.js';
import { SessionFixture } from './helpers/claude-transcript.js';
import { createTestEnv, type StubCall, type TestEnv } from './helpers/harness.js';

const HAIKU = { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' };

let seq = 0;
function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_${seq}`, ts, type, ...body });
}

let clock = Date.now() - 60 * 60 * 1000;
function nextTs(): string {
  clock += 60_000;
  return new Date(clock).toISOString();
}

/** A Planning session on issue 42 as an earlier wrapper run would have logged it, in the test worktree. */
function addSession(
  env: TestEnv,
  options: { id?: string; kind?: string; issue?: number; worktree?: string; open?: boolean } = {},
): void {
  const session = options.id ?? 'ses_grill';
  append(env, 'session.started', nextTs(), {
    session,
    kind: options.kind ?? 'grill',
    project: { repo: 'acme/widgets' },
    issue: options.issue ?? 42,
    worktree: options.worktree ?? env.worktree,
    route: { ...HAIKU, harnessVersion: '2.1.328' },
  });
  if (options.open !== true) {
    append(env, 'session.ended', nextTs(), { session, via: 'exit', exitCode: 0 });
  }
}

function orcaCalls(env: TestEnv, command: string, sub: string): StubCall[] {
  return env.logs('orca-ide').filter((call) => call.argv[0] === command && call.argv[1] === sub);
}

function git(env: TestEnv, args: string[]): string {
  return execFileSync('git', args, { cwd: env.worktree, encoding: 'utf8' }).trim();
}

test("cph start implements a grilled Ticket in the grill's worktree and creates no other", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addSession(env);

  const result = await env.runCli(['start', '42']);
  assert.equal(result.code, 0, result.output);

  assert.deepEqual(orcaCalls(env, 'worktree', 'create'), []);
  assert.deepEqual(
    orcaCalls(env, 'agent', 'launch').map((call) => call.argv),
    [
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
        '/implement 42',
        '--focus',
      ],
    ],
  );

  const [launch] = env.readPendingLaunches();
  assert.ok(launch);
  assert.equal(launch['key'], `attempt:${env.worktree}`);
  assert.equal(launch['worktree'], env.worktree);
  assert.equal(launch['prompt'], '/implement 42');
  assert.deepEqual(launch['route'], HAIKU);
});

test("the wrapper starts the Attempt on the grill's branch, with the handoff commit as its base", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addSession(env);
  await env.planLaunch();
  const head = git(env, ['rev-parse', 'HEAD']);

  const result = await env.runWrapper({ args: ['--prefill', '/implement 42'] });
  assert.equal(result.code, 0, result.output);

  const started = env.events().find((event) => event['type'] === 'attempt.started');
  assert.ok(started, 'attempt.started was written');
  assert.deepEqual(started['ticket'], { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' });
  assert.equal(started['worktree'], env.worktree);
  assert.equal(started['branch'], 'issue-42');
  assert.deepEqual(started['base'], { branch: 'main', sha: head });
  assert.notEqual(head, env.mainSha);
  assert.deepEqual(started['handoff'], [{ sha: head, subject: 'work' }]);
  assert.deepEqual(env.readPendingLaunches(), []);
});

test('cph start refuses a grill worktree with uncommitted tracked changes, naming them', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addSession(env);
  writeFileSync(join(env.worktree, 'README.md'), 'edited\n');
  writeFileSync(join(env.worktree, 'staged.md'), 'staged\n');
  git(env, ['add', 'staged.md']);

  const result = await env.runCli(['start', '42']);

  assert.notEqual(result.code, 0);
  assert.match(result.output, /uncommitted changes to tracked files \(M README\.md, A staged\.md\)/);
  assert.ok(result.output.includes(env.worktree), result.output);
  assert.deepEqual(env.readPendingLaunches(), []);
  assert.deepEqual(env.logs('orca-ide'), []);
});

test('untracked files do not block the handoff', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addSession(env);
  writeFileSync(join(env.worktree, 'scratch.txt'), 'scratch\n');

  const result = await env.runCli(['start', '42']);

  assert.equal(result.code, 0, result.output);
  assert.equal(orcaCalls(env, 'agent', 'launch').length, 1);
});

test("the launch API reuses the grill's worktree, and answers a dirty one with a 400", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setRepos([
    { id: 'r1', displayName: 'widgets', gitRemoteIdentity: { canonicalKey: 'github.com/acme/widgets' } },
  ]);
  addSession(env);
  const ui = await env.startUi();
  const request = { repo: 'acme/widgets', issue: 42, kind: 'implement' };

  writeFileSync(join(env.worktree, 'README.md'), 'edited\n');
  const refused = await ui.postJson('api/launch', request);
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /uncommitted changes to tracked files \(M README\.md\)/);
  assert.deepEqual(orcaCalls(env, 'agent', 'launch'), []);

  git(env, ['checkout', 'README.md']);
  const launched = await ui.postJson('api/launch', request);
  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  assert.equal((launched.body as { key: string }).key, `attempt:${env.worktree}`);
  assert.equal(orcaCalls(env, 'agent', 'launch').length, 1);
  assert.deepEqual(orcaCalls(env, 'worktree', 'create'), []);
});

for (const [name, arrange] of [
  ['no Planning session', () => {}],
  ['only a triage session', (env: TestEnv) => addSession(env, { kind: 'triage' })],
  ['only a wayfinder session', (env: TestEnv) => addSession(env, { kind: 'wayfinder' })],
  ["only another issue's grill", (env: TestEnv) => addSession(env, { issue: 7 })],
  ['a grill whose worktree is gone', (env: TestEnv) => addSession(env, { worktree: join(env.root, 'removed') })],
  [
    'a grill folder that is no longer a worktree',
    (env: TestEnv) => {
      mkdirSync(join(env.root, 'leftover'));
      addSession(env, { worktree: join(env.root, 'leftover') });
    },
  ],
  [
    "a newer grill whose worktree is gone, over an older one's",
    (env: TestEnv) => {
      addSession(env);
      addSession(env, { id: 'ses_newer', worktree: join(env.root, 'removed') });
    },
  ],
] as const) {
  test(`with ${name}, Implement creates a worktree as before`, async (t) => {
    const env = createTestEnv();
    t.after(() => env.cleanup());
    arrange(env);

    const result = await env.runCli(['start', '42']);

    assert.equal(result.code, 0, result.output);
    assert.equal(orcaCalls(env, 'worktree', 'create').length, 1);
    assert.deepEqual(orcaCalls(env, 'agent', 'launch'), []);
    const [launch] = env.readPendingLaunches();
    assert.equal(launch?.['key'], 'acme/widgets#42');
    assert.equal(launch?.['worktree'], null);
  });
}

test("Implement after a grill still open starts in its worktree, and the Attempt ends that grill session", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addSession(env, { open: true });

  const planned = await env.runCli(['start', '42']);
  assert.equal(planned.code, 0, planned.output);
  assert.deepEqual(orcaCalls(env, 'worktree', 'create'), []);
  assert.equal(orcaCalls(env, 'agent', 'launch').length, 1);

  const result = await env.runWrapper({ args: ['--prefill', '/implement 42'] });
  assert.equal(result.code, 0, result.output);

  const events = env.events();
  const started = events.findIndex((event) => event['type'] === 'attempt.started');
  const ended = events.filter((event) => event['type'] === 'session.ended');
  assert.deepEqual(
    ended.map((event) => ({ session: event['session'], via: event['via'] })),
    [{ session: 'ses_grill', via: 'attempt' }],
  );
  assert.ok(started >= 0, 'attempt.started was written');
  assert.ok(events.indexOf(ended[0]!) < started, 'the grill ends before the Attempt starts');
  assert.equal(events[started]!['worktree'], env.worktree);
  assert.deepEqual(env.readPendingLaunches(), []);
});

test("Implement opens in a diagnose session's worktree and ends the open session, as after a grill", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addSession(env, { id: 'ses_diagnose', kind: 'diagnose', open: true });

  const planned = await env.runCli(['start', '42']);
  assert.equal(planned.code, 0, planned.output);
  assert.deepEqual(orcaCalls(env, 'worktree', 'create'), []);
  assert.equal(orcaCalls(env, 'agent', 'launch').length, 1);

  const result = await env.runWrapper({ args: ['--prefill', '/implement 42'] });
  assert.equal(result.code, 0, result.output);

  const events = env.events();
  const started = events.findIndex((event) => event['type'] === 'attempt.started');
  const ended = events.filter((event) => event['type'] === 'session.ended');
  assert.deepEqual(
    ended.map((event) => ({ session: event['session'], via: event['via'] })),
    [{ session: 'ses_diagnose', via: 'attempt' }],
  );
  assert.ok(started >= 0, 'attempt.started was written');
  assert.ok(events.indexOf(ended[0]!) < started, 'the session ends before the Attempt starts');
  assert.equal(events[started]!['worktree'], env.worktree);
});

test('a second Implement is refused while the first still waits for its tab', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addSession(env);
  await env.planLaunch();
  const [first] = env.readPendingLaunches();

  const result = await env.runCli(['start', '42']);

  assert.notEqual(result.code, 0);
  assert.match(result.output, /already waiting for its tab/);
  assert.deepEqual(env.readPendingLaunches(), [first]);
  assert.equal(orcaCalls(env, 'agent', 'launch').length, 1);
});

test('a failed tab launch leaves no pending record behind', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addSession(env);

  const result = await env.runCli(['start', '42'], { env: { STUB_ORCA_LAUNCH_FAIL: '1' } });

  assert.notEqual(result.code, 0);
  assert.deepEqual(env.readPendingLaunches(), []);
});

/** Writes a file and commits it in the worktree, as a Harness or the human would. */
function commit(env: TestEnv, file: string, message: string): string {
  writeFileSync(join(env.worktree, file), `${message}\n`);
  git(env, ['add', file]);
  git(env, ['commit', '-m', message]);
  return git(env, ['rev-parse', 'HEAD']);
}

/** Plans and runs an Implement Attempt in the grill's worktree, returning its `attempt.started`. */
async function startAttempt(env: TestEnv): Promise<Record<string, unknown>> {
  await env.planLaunch();
  const result = await env.runWrapper({ args: ['--prefill', '/implement 42'] });
  assert.equal(result.code, 0, result.output);
  const started = env.events().filter((event) => event['type'] === 'attempt.started').at(-1);
  assert.ok(started);
  return started;
}

/** A Harness transcript, in the Attempt's session, whose `git commit` calls made these commits. */
function transcript(env: TestEnv, started: Record<string, unknown>, shas: string[]): void {
  const at = new Date(Date.parse(String(started['ts'])) + 1).toISOString();
  const session = new SessionFixture(env.claudeConfig, env.worktree).human(at, 'build it');
  shas.forEach((sha, index) => {
    session
      .toolCall(at, `toolu_${sha}_${index}`, 'Bash', { command: 'git commit' })
      .toolResult(at, `toolu_${sha}_${index}`, `[issue-42 ${sha.slice(0, 7)}] committed\n`);
  });
  session.write();
}

/** An open PR whose commit list is everything on the branch, as GitHub would give it. */
function openPr(env: TestEnv, commits: Array<[sha: string, subject: string]>): void {
  env.setPrs([
    {
      number: 7,
      url: 'https://github.com/acme/widgets/pull/7',
      state: 'OPEN',
      mergedAt: null,
      mergeCommit: null,
      commits: commits.map(([oid, messageHeadline]) => ({ oid, messageHeadline, messageBody: '' })),
    },
  ]);
}

async function collected(env: TestEnv, attempt: unknown): Promise<Record<string, unknown>> {
  const result = await env.runCli(['collect', '--all']);
  assert.equal(result.code, 0, result.output);
  const snapshot = env
    .events()
    .filter((event) => event['type'] === 'attempt.observed' && event['attempt'] === attempt)
    .at(-1);
  assert.ok(snapshot);
  return snapshot;
}

test("the grill's commits in the PR are not the Attempt's hand commits", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const grillSha = git(env, ['rev-parse', 'HEAD']);
  addSession(env);
  const started = await startAttempt(env);
  const own = commit(env, 'built.txt', 'build the widget');
  transcript(env, started, [own]);
  openPr(env, [[grillSha, 'work'], [own, 'build the widget']]);

  const snapshot = await collected(env, started['attempt']);

  assert.deepEqual(snapshot['commits'], { harness: [own], hand: [], uncertain: false });
});

test("the grill's commits stay out once the worktree is gone", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const grillSha = git(env, ['rev-parse', 'HEAD']);
  addSession(env);
  const started = await startAttempt(env);
  const own = commit(env, 'built.txt', 'build the widget');
  transcript(env, started, [own]);
  openPr(env, [[grillSha, 'work'], [own, 'build the widget']]);
  rmSync(env.worktree, { recursive: true, force: true });

  const result = await env.runCli(['collect', '--all'], { cwd: env.root });
  assert.equal(result.code, 0, result.output);
  const snapshot = env.events().filter((event) => event['type'] === 'attempt.observed').at(-1);

  assert.deepEqual(snapshot?.['commits'], { harness: [own], hand: [], uncertain: false });
});

test("a rebased grill commit is left out too, and marks the split uncertain", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addSession(env);
  const started = await startAttempt(env);
  const own = commit(env, 'built.txt', 'build the widget');
  transcript(env, started, [own]);
  // After a rebase on GitHub the grill's commit is listed under a SHA nothing here has seen.
  openPr(env, [['b'.repeat(40), 'work'], [own, 'build the widget']]);

  const snapshot = await collected(env, started['attempt']);

  assert.deepEqual(snapshot['commits'], { harness: [own], hand: [], uncertain: true });
});

test("a later Attempt's commits in the same worktree are not the earlier one's", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const grillSha = git(env, ['rev-parse', 'HEAD']);
  addSession(env);
  const first = await startAttempt(env);
  const firstSha = commit(env, 'first.txt', 'first try');
  transcript(env, first, [firstSha]);
  const second = await startAttempt(env);
  const secondSha = commit(env, 'second.txt', 'second try');
  transcript(env, second, [secondSha]);
  openPr(env, [[grillSha, 'work'], [firstSha, 'first try'], [secondSha, 'second try']]);

  const earlier = await collected(env, first['attempt']);
  const later = await collected(env, second['attempt']);

  assert.deepEqual(earlier['commits'], { harness: [firstSha], hand: [], uncertain: false });
  assert.deepEqual(later['commits'], { harness: [secondSha], hand: [], uncertain: false });
});

test("a Review's commits stop where a later Attempt in the same worktree starts", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const grillSha = git(env, ['rev-parse', 'HEAD']);
  addSession(env);
  const first = await startAttempt(env);
  const firstSha = commit(env, 'first.txt', 'first try');
  transcript(env, first, [firstSha]);
  append(env, 'review.started', new Date().toISOString(), {
    review: 'rev_1',
    attempt: first['attempt'],
    ticket: first['ticket'],
    worktree: env.worktree,
    branch: 'issue-42',
    head: firstSha,
    route: { ...HAIKU, harnessVersion: '2.1.328' },
    tier: 'haiku-high',
  });
  const reviewSha = commit(env, 'reviewed.txt', 'review fix');
  append(env, 'review.ended', nextTs(), { review: 'rev_1', via: 'exit', exitCode: 0 });
  const second = await startAttempt(env);
  const secondSha = commit(env, 'second.txt', 'second try');
  openPr(env, [[grillSha, 'work'], [firstSha, 'first try'], [reviewSha, 'review fix'], [secondSha, 'second try']]);

  await collected(env, second['attempt']);
  const review = env.events().filter((event) => event['type'] === 'review.observed').at(-1);

  // No transcript here shows the Review committing, so its one commit counts as made by hand.
  assert.deepEqual(review?.['commits'], { harness: [], hand: [reviewSha], uncertain: false });
});

test("an Escalation reuses the grill worktree over the previous Attempt's uncommitted work", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addSession(env);
  append(env, 'attempt.started', nextTs(), {
    attempt: 'att_one',
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    phase: 'build',
    kind: 'implement',
    worktree: env.worktree,
    branch: 'issue-42',
    route: { ...HAIKU, harnessVersion: null },
    tier: 'haiku-high',
    tags: [],
  });
  writeFileSync(join(env.worktree, 'README.md'), 'work in progress\n');

  const result = await env.runCli(['escalate', '--to', 'sonnet-high']);

  assert.equal(result.code, 0, result.output);
  const [launch] = env.readPendingLaunches();
  assert.equal(launch?.['key'], `attempt:${env.worktree}`);
  assert.equal(orcaCalls(env, 'agent', 'launch').length, 1);
  assert.deepEqual(orcaCalls(env, 'worktree', 'create'), []);
});

test('an Implement is refused while a Review waits for a tab in the same worktree', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addSession(env);
  append(env, 'attempt.started', nextTs(), {
    attempt: 'att_done',
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    phase: 'build',
    kind: 'implement',
    worktree: env.worktree,
    branch: 'issue-42',
    route: { ...HAIKU, harnessVersion: '2.1.328' },
    tier: 'haiku-high',
    tags: [],
  });
  append(env, 'attempt.ended', nextTs(), {
    attempt: 'att_done',
    via: 'menu',
    reason: 'done',
    blame: null,
  });

  const ui = await env.startUi();
  const review = await ui.postJson('api/review', { attempt: 'att_done' });
  assert.equal(review.status, 200, JSON.stringify(review.body));

  const result = await env.runCli(['start', '42']);

  assert.notEqual(result.code, 0);
  assert.match(result.output, /already waiting for its tab/);
  assert.deepEqual(orcaCalls(env, 'worktree', 'create'), []);
});

test('a handoff git cannot read is refused rather than recorded empty', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  assert.throws(
    () => readHandoff({ cwd: env.worktree, env: env.env(), baseRefs: ['refs/heads/does-not-exist'] }),
    /no base ref .* resolves/,
  );
});
