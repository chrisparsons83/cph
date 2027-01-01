import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { planAndLaunch } from '../src/launch.js';
import { SessionFixture } from './helpers/claude-transcript.js';
import { createTestEnv, labelEdits, setWidgetsProject, type TestEnv } from './helpers/harness.js';
import { at } from './helpers/resume.js';

const HAIKU = { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' };

let seq = 0;
function append(env: TestEnv, type: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({
    v: 1,
    id: `evt_guard_${seq}`,
    ts: new Date(Date.UTC(2026, 10, 22, 9, seq)).toISOString(),
    type,
    ...body,
  });
}

/** Seeds an Implement Attempt on issue 42 that has not ended. */
function startAttempt(env: TestEnv, id = 'att_live'): void {
  append(env, 'attempt.started', {
    attempt: id,
    phase: 'build',
    kind: 'implement',
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    worktree: env.worktree,
    branch: 'issue-42',
    route: { ...HAIKU, harnessVersion: '2.1.328' },
    tier: 'haiku-high',
    tags: [],
  });
}

function endAttempt(
  env: TestEnv,
  id = 'att_live',
  reason: string | null = 'done',
  via = 'menu',
): void {
  append(env, 'attempt.ended', { attempt: id, via, reason, blame: null });
}

function startReview(env: TestEnv, id = 'rev_live', attempt = 'att_live'): void {
  append(env, 'review.started', {
    review: id,
    attempt,
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    worktree: env.worktree,
    branch: 'issue-42',
    head: env.mainSha,
    route: { ...HAIKU, harnessVersion: '2.1.328' },
    tier: 'haiku-high',
    override: false,
  });
}

function endReview(env: TestEnv, id = 'rev_live'): void {
  append(env, 'review.ended', { review: id, via: 'exit', exitCode: 0 });
}

let pendingSeq = 0;
function writePending(env: TestEnv, patch: Record<string, unknown> = {}): Record<string, unknown> {
  pendingSeq += 1;
  const key = typeof patch['key'] === 'string' ? patch['key'] : 'acme/widgets#42';
  const record = {
    v: 1,
    id: `pln_wait_${pendingSeq}`,
    ts: new Date().toISOString(),
    key,
    kind: 'implement',
    project: { repo: 'acme/widgets' },
    issue: 42,
    spec: {
      title: 'Build the widget',
      bodySha256: 'a'.repeat(64),
      issueUpdatedAt: '2026-11-22T09:00:00Z',
    },
    route: HAIKU,
    tier: 'haiku-high',
    ladderVersion: 2,
    router: { size: 'M', verifiable: true, source: 'label', pick: { tier: 'haiku-high', route: HAIKU } },
    tags: [],
    override: false,
    note: null,
    prevAttempt: null,
    escalation: null,
    escalationNote: null,
    prompt: '/implement 42',
    worktree: null,
    ...patch,
  };
  mkdirSync(env.pendingDir, { recursive: true });
  writeFileSync(
    join(env.pendingDir, `${Buffer.from(String(record.key)).toString('base64url')}.json`),
    JSON.stringify(record),
  );
  return record;
}

function agePendingRecords(env: TestEnv, minutesAgo = 6): void {
  for (const file of readdirSync(env.pendingDir).filter((name) => name.endsWith('.json'))) {
    const path = join(env.pendingDir, file);
    const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...record, ts: new Date(Date.now() - minutesAgo * 60_000).toISOString() }));
  }
}

test('the launch API refuses while an Attempt is in flight, naming it and writing nothing', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  setWidgetsProject(env, env.worktree);
  env.setIssue({ labels: [{ name: 'ready-for-agent' }] });
  startAttempt(env, 'att_live');
  const ui = await env.startUi();

  const refused = await ui.postJson('api/launch', {
    repo: 'acme/widgets',
    issue: 42,
    kind: 'implement',
    size: 's',
    verifiable: true,
  });

  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  const message = (refused.body as { error: string }).error;
  assert.match(message, /att_live/);
  assert.match(message, /Resume it or end it first/);
  assert.deepEqual(env.readPendingLaunches(), []);
  assert.deepEqual(labelEdits(env), []);
  assert.deepEqual(env.logs('orca-ide'), []);
});

test('cph start is refused while an Attempt is in flight, including an Interrupted one', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  startAttempt(env, 'att_interrupted');

  const result = await env.runCli(['start', '42']);

  assert.notEqual(result.code, 0);
  assert.match(result.output, /att_interrupted/);
  assert.match(result.output, /Resume/);
  assert.deepEqual(env.readPendingLaunches(), []);
  assert.deepEqual(env.logs('orca-ide'), []);
});

test('a launch is refused while a Review is in flight on one of the Ticket Attempts', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  startAttempt(env, 'att_done');
  endAttempt(env, 'att_done');
  startReview(env, 'rev_live', 'att_done');

  const result = await env.runCli(['start', '42']);

  assert.notEqual(result.code, 0);
  assert.match(result.output, /rev_live/);
  assert.match(result.output, /end it first/);
  assert.deepEqual(env.readPendingLaunches(), []);
  assert.deepEqual(env.logs('orca-ide'), []);
});

test('a second launch is refused while the first still waits for its tab in a new worktree', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();
  const [first] = env.readPendingLaunches();
  assert.ok(first);
  const orcaBefore = env.logs('orca-ide').length;

  const second = await env.runCli(['start', '42']);

  assert.notEqual(second.code, 0);
  assert.match(second.output, /already waiting for its tab/);
  assert.deepEqual(env.readPendingLaunches(), [first]);
  assert.equal(env.logs('orca-ide').length, orcaBefore);
});

test('a launch is refused while a grill for the issue still waits for its tab, and the grill record is unchanged', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  setWidgetsProject(env, env.worktree);
  const ui = await env.startUi();
  const planned = await ui.postJson('api/planning', { button: 'grill-issue', repo: 'acme/widgets', issue: 42 });
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  const before = env.readPendingLaunches();
  assert.equal(before.length, 1);
  assert.equal(before[0]?.['kind'], 'grill');
  const orcaBefore = env.logs('orca-ide').length;

  const refused = await env.runCli(['start', '42']);

  assert.notEqual(refused.code, 0);
  assert.match(refused.output, /already waiting for its tab/);
  assert.deepEqual(env.readPendingLaunches(), before);
  assert.equal(env.logs('orca-ide').length, orcaBefore);
});

test('a launch is refused while a Review of the Ticket waits for its tab', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  startAttempt(env, 'att_done');
  endAttempt(env, 'att_done');
  const ui = await env.startUi();
  const review = await ui.postJson('api/review', { attempt: 'att_done' });
  assert.equal(review.status, 200, JSON.stringify(review.body));
  const before = env.readPendingLaunches();
  assert.equal(before[0]?.['kind'], 'review');
  const orcaBefore = env.logs('orca-ide').length;

  const refused = await env.runCli(['start', '42']);

  assert.notEqual(refused.code, 0);
  assert.match(refused.output, /already waiting for its tab/);
  assert.deepEqual(env.readPendingLaunches(), before);
  assert.equal(env.logs('orca-ide').length, orcaBefore);
});

test('a launch is refused while a Resume of the Ticket Attempt waits for its tab', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  startAttempt(env, 'att_closed');
  endAttempt(env, 'att_closed', null, 'sighup');
  new SessionFixture(env.claudeConfig, env.worktree, 'att-conv').skill(at(1), 'implement', '42').said(at(2), 'working').write();
  const ui = await env.startUi();
  const resumed = await ui.postJson('api/resume', { family: 'attempt', id: 'att_closed' });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  const before = env.readPendingLaunches();
  assert.equal(before[0]?.['kind'], 'resume');
  const orcaBefore = env.logs('orca-ide').length;

  const refused = await env.runCli(['start', '42']);

  assert.notEqual(refused.code, 0);
  assert.match(refused.output, /already waiting for its tab/);
  assert.deepEqual(env.readPendingLaunches(), before);
  assert.equal(env.logs('orca-ide').length, orcaBefore);
});

test('a launch is refused while a Resume of the Ticket Review waits for its tab', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  startAttempt(env, 'att_1');
  endAttempt(env, 'att_1');
  startReview(env, 'rev_1', 'att_1');
  endReview(env, 'rev_1');
  new SessionFixture(env.claudeConfig, env.worktree, 'rev-conv').skill(at(1), 'implement', '42').said(at(2), 'working').write();
  const ui = await env.startUi();
  const resumed = await ui.postJson('api/resume', { family: 'review', id: 'rev_1' });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  const before = env.readPendingLaunches();
  assert.equal(before[0]?.['kind'], 'resume');
  const orcaBefore = env.logs('orca-ide').length;

  const refused = await env.runCli(['start', '42']);

  assert.notEqual(refused.code, 0);
  assert.match(refused.output, /already waiting for its tab/);
  assert.deepEqual(env.readPendingLaunches(), before);
  assert.equal(env.logs('orca-ide').length, orcaBefore);
});

test('a waiting record older than five minutes is stranded and does not refuse a launch', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  setWidgetsProject(env, env.worktree);
  const ui = await env.startUi();
  assert.equal(
    (await ui.postJson('api/planning', { button: 'grill-issue', repo: 'acme/widgets', issue: 42 })).status,
    200,
  );
  agePendingRecords(env);
  const orcaBefore = env.logs('orca-ide').length;

  const launched = await env.runCli(['start', '42']);

  assert.equal(launched.code, 0, launched.output);
  const [launch] = env.readPendingLaunches();
  assert.ok(launch);
  assert.equal(launch['key'], 'acme/widgets#42');
  assert.equal(launch['kind'], 'implement');
  assert.equal(
    env.logs('orca-ide').filter((call) => call.argv[0] === 'worktree' && call.argv[1] === 'create').length,
    2,
  );
  assert.ok(env.logs('orca-ide').length > orcaBefore);
});

test('Escalate is refused while another launch for the Ticket waits, leaving its Attempt open', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  startAttempt(env, 'att_one');
  writePending(env);
  const before = env.readPendingLaunches();

  const result = await env.runCli(['escalate', '--to', 'sonnet-high']);

  assert.notEqual(result.code, 0);
  assert.match(result.output, /already waiting for its tab/);
  assert.match(result.output, /att_one is still open/);
  assert.equal(env.events().filter((event) => event['type'] === 'attempt.ended').length, 0);
  assert.deepEqual(env.readPendingLaunches(), before);
  assert.deepEqual(env.logs('orca-ide'), []);
});

test('the page refuses Escalate while another launch for the Ticket waits, without calling Orca', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  startAttempt(env, 'att_one');
  writePending(env);
  const before = env.readPendingLaunches();
  const ui = await env.startUi();

  const refused = await ui.postJson('api/escalate', { attempt: 'att_one' });

  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  const message = (refused.body as { error: string }).error;
  assert.match(message, /already waiting for its tab/);
  assert.match(message, /att_one is still open/);
  assert.equal(env.events().filter((event) => event['type'] === 'attempt.ended').length, 0);
  assert.deepEqual(env.readPendingLaunches(), before);
  assert.deepEqual(env.logs('orca-ide'), []);
});

test('a launch for a different Ticket in the same Project is allowed', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  startAttempt(env, 'att_other');
  writePending(env);

  const result = await env.runCli(['start', '43']);

  assert.equal(result.code, 0, result.output);
  assert.deepEqual(
    env.readPendingLaunches().map((record) => record['key']).sort(),
    ['acme/widgets#42', 'acme/widgets#43'],
  );
  assert.equal(
    env.logs('orca-ide').filter((call) => call.argv[0] === 'worktree' && call.argv[1] === 'create').length,
    1,
  );
});

test('a launch is allowed once every Attempt and Review has ended, even with a PR open', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  startAttempt(env, 'att_done');
  endAttempt(env, 'att_done');
  startReview(env, 'rev_done', 'att_done');
  endReview(env, 'rev_done');
  append(env, 'attempt.observed', {
    attempt: 'att_done',
    pr: { number: 7, state: 'OPEN', url: 'https://github.com/acme/widgets/pull/7' },
  });

  const result = await env.runCli(['start', '42']);

  assert.equal(result.code, 0, result.output);
  assert.equal(env.readPendingLaunches()[0]?.['key'], 'acme/widgets#42');
});

test("a launch leaves another Ticket's stranded record in place, for a slow tab to pick up", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  writePending(env, { key: 'acme/widgets#50', issue: 50 });
  agePendingRecords(env);

  const result = await env.runCli(['start', '42']);

  assert.equal(result.code, 0, result.output);
  assert.deepEqual(
    env.readPendingLaunches().map((record) => record['key']).sort(),
    ['acme/widgets#42', 'acme/widgets#50'],
  );
});

test("the page refuses a repo Orca doesn't list even when the grill's worktree would be reused", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setRepos([]);
  env.setIssue({ labels: [{ name: 'ready-for-agent' }] });
  append(env, 'session.started', {
    session: 'ses_grill',
    kind: 'grill',
    project: { repo: 'acme/widgets' },
    issue: 42,
    worktree: env.worktree,
    route: { ...HAIKU, harnessVersion: '2.1.328' },
  });
  append(env, 'session.ended', { session: 'ses_grill', via: 'exit', exitCode: 0 });
  const ui = await env.startUi();

  const refused = await ui.postJson('api/launch', {
    repo: 'acme/widgets',
    issue: 42,
    kind: 'implement',
    size: 's',
    verifiable: true,
  });

  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match((refused.body as { error: string }).error, /not one of Orca's repos/);
  assert.deepEqual(env.readPendingLaunches(), []);
  assert.deepEqual(labelEdits(env), []);
  assert.deepEqual(
    env.logs('orca-ide').filter((call) => call.argv[0] === 'agent'),
    [],
  );
});

test('of two launches of one Ticket at once, only one goes ahead', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const results = await Promise.all([env.runCli(['start', '42']), env.runCli(['start', '42'])]);

  assert.equal(results.filter((result) => result.code === 0).length, 1, results.map((result) => result.output).join('\n'));
  assert.equal(env.readPendingLaunches().length, 1);
  assert.equal(env.logs('orca-ide').filter((call) => call.argv[1] === 'create').length, 1);
});

test('a record another process wrote since the check is not replaced', (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  let other: Record<string, unknown> | undefined;

  assert.throws(
    () =>
      planAndLaunch(
        { repo: 'acme/widgets', issue: 42, kind: 'implement' },
        {
          env: env.env(),
          cwd: env.worktree,
          // Runs between the planner's check and its write.
          orcaProject: () => {
            other = writePending(env);
            return { id: 'r1', path: env.worktree };
          },
        },
      ),
    /already waiting for its tab/,
  );

  assert.deepEqual(env.readPendingLaunches(), [other]);
  assert.deepEqual(env.logs('orca-ide'), []);
});
