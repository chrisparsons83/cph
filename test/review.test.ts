import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTestEnv, type StubCall, type TestEnv } from './helpers/harness.js';

const SONNET = { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' };
const OPUS_MEDIUM = { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' };
const HAIKU = { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' };

let clock = Date.now() - 60 * 60 * 1000;
function nextTs(): string {
  clock += 60_000;
  return new Date(clock).toISOString();
}

/** An Attempt as an earlier wrapper run would have logged it, ended (or not) as asked. */
function addAttempt(
  env: TestEnv,
  id: string,
  options: { reason?: 'done' | 'escalated' | 'abandoned' | null; open?: boolean; pr?: string | null; issue?: number } = {},
): void {
  const issue = options.issue ?? 42;
  env.appendEvent({
    v: 1,
    id: `evt_${id}_start`,
    ts: nextTs(),
    type: 'attempt.started',
    attempt: id,
    ticket: { repo: 'acme/widgets', issue, key: `acme/widgets#${issue}` },
    phase: 'build',
    kind: 'implement',
    worktree: env.worktree,
    branch: 'issue-42',
    route: { ...HAIKU, harnessVersion: '2.1.328' },
    tier: 'haiku-high',
    tags: [],
  });
  if (options.open !== true) {
    env.appendEvent({
      v: 1,
      id: `evt_${id}_end`,
      ts: nextTs(),
      type: 'attempt.ended',
      attempt: id,
      via: 'menu',
      reason: options.reason === undefined ? 'done' : options.reason,
      routeAgain: null,
      blame: null,
    });
  }
  if (options.pr != null) {
    env.appendEvent({
      v: 1,
      id: `evt_${id}_obs`,
      ts: nextTs(),
      type: 'attempt.observed',
      attempt: id,
      pr: { number: 7, state: options.pr },
    });
  }
}

function addReview(env: TestEnv, attempt: string): void {
  env.appendEvent({
    v: 1,
    id: `evt_${attempt}_review`,
    ts: nextTs(),
    type: 'review.started',
    review: `rev_${attempt}`,
    attempt,
    route: { ...SONNET, harnessVersion: '2.1.328' },
    tier: 'sonnet-high',
  });
}

function orcaCalls(env: TestEnv, command: string, sub: string): StubCall[] {
  return env.logs('orca-ide').filter((call) => call.argv[0] === command && call.argv[1] === sub);
}

interface AttemptRow {
  id: string;
  review: { available: boolean; reason: string | null };
}

async function reviewStates(env: TestEnv): Promise<Record<string, AttemptRow['review']>> {
  const ui = await env.startUi();
  const inFlight = (await ui.getJson('api/in-flight')).body as { attempts: AttemptRow[] };
  const recent = await ui.getJson('api/recent');
  assert.equal(recent.status, 200, JSON.stringify(recent.body));
  const rows = [...inFlight.attempts, ...(recent.body as { attempts: AttemptRow[] }).attempts];
  return Object.fromEntries(rows.map((row) => [row.id, row.review]));
}

test('only a done Attempt that is not Settled and has no Review can be reviewed; the rest say why not', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addAttempt(env, 'att_done');
  addAttempt(env, 'att_open_pr', { pr: 'open' });
  addAttempt(env, 'att_running', { open: true });
  addAttempt(env, 'att_running_open_pr', { open: true, pr: 'open' });
  addAttempt(env, 'att_running_merged', { open: true, pr: 'merged' });
  addAttempt(env, 'att_running_closed', { open: true, pr: 'closed' });
  addAttempt(env, 'att_unmarked', { reason: null });
  addAttempt(env, 'att_escalated', { reason: 'escalated' });
  addAttempt(env, 'att_abandoned', { reason: 'abandoned' });
  addAttempt(env, 'att_merged', { pr: 'merged' });
  addAttempt(env, 'att_closed', { pr: 'closed' });
  addAttempt(env, 'att_reviewed');
  addReview(env, 'att_reviewed');

  const states = await reviewStates(env);

  assert.deepEqual(states['att_done'], { available: true, reason: null });
  assert.deepEqual(states['att_open_pr'], { available: true, reason: null });
  assert.deepEqual(states['att_running'], { available: true, reason: null });
  assert.deepEqual(states['att_running_open_pr'], { available: true, reason: null });
  for (const [id, reason] of [
    ['att_unmarked', /no end reason/],
    ['att_escalated', /escalated/],
    ['att_abandoned', /abandoned/],
    ['att_merged', /merged/],
    ['att_closed', /closed/],
    ['att_running_merged', /merged/],
    ['att_running_closed', /closed/],
    ['att_reviewed', /already has a Review/],
  ] as const) {
    assert.equal(states[id]?.available, false, id);
    assert.match(states[id]?.reason ?? '', reason, id);
  }
});

test('the Review pick comes from the Review rule table and the Ladder', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addAttempt(env, 'att_done');
  env.setIssue({ labels: [{ name: 'size:l' }, { name: 'verifiable:no' }] });

  const ui = await env.startUi();
  const pick = await ui.getJson('api/review-pick?attempt=att_done');

  assert.equal(pick.status, 200, JSON.stringify(pick.body));
  const body = pick.body as Record<string, unknown>;
  assert.deepEqual(body['pick'], { name: 'opus-medium', route: OPUS_MEDIUM });
  assert.deepEqual(body['score'], { size: 'L', verifiable: false, source: 'label', unscored: false });
  assert.deepEqual(
    (body['ladder'] as Array<{ name: string }>).map((tier) => tier.name),
    ['flash-high', 'haiku-high', 'sonnet-high', 'opus-medium', 'opus-high'],
  );
});

test('an Unscored Ticket is reviewed on the unscored entry', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addAttempt(env, 'att_done');
  env.setIssue({ labels: [{ name: 'size:l' }] });

  const ui = await env.startUi();
  const body = (await ui.getJson('api/review-pick?attempt=att_done')).body as Record<string, unknown>;
  assert.deepEqual(body['pick'], { name: 'sonnet-high', route: SONNET });
  assert.equal((body['score'] as { unscored: boolean }).unscored, true);
});

test('launching a Review opens a tab in the Attempt\'s worktree with /review and creates no worktree', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addAttempt(env, 'att_done');

  const ui = await env.startUi();
  const launched = await ui.postJson('api/review', { attempt: 'att_done' });

  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  assert.deepEqual(launched.body, {
    attempt: 'att_done',
    tier: 'sonnet-high',
    route: SONNET,
    override: false,
    prompt: '/review 42',
  });
  assert.deepEqual(orcaCalls(env, 'worktree', 'create'), [], 'a Review never creates a worktree');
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
      '/review 42',
      '--focus',
    ],
  ]);

  const [pending] = env.readPendingLaunches();
  assert.ok(pending, 'the planner wrote a pending launch');
  assert.equal(pending['kind'], 'review');
  assert.equal(pending['attempt'], 'att_done');
  assert.equal(pending['tier'], 'sonnet-high');
  assert.equal(pending['override'], false);
  assert.deepEqual((pending['router'] as { pick: unknown }).pick, { tier: 'sonnet-high', route: SONNET });
});

test('an Override on a Review keeps the Router\'s pick next to the Tier that will run', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addAttempt(env, 'att_done');

  const ui = await env.startUi();
  const launched = await ui.postJson('api/review', { attempt: 'att_done', tier: 'flash-high' });

  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  const [pending] = env.readPendingLaunches();
  assert.equal(pending!['tier'], 'flash-high');
  assert.equal(pending!['override'], true);
  assert.deepEqual(pending!['tags'], ['override']);
  assert.deepEqual((pending!['router'] as { pick: unknown }).pick, { tier: 'sonnet-high', route: SONNET });
  const argv = orcaCalls(env, 'agent', 'launch')[0]?.argv ?? [];
  assert.equal(argv[argv.indexOf('--agent') + 1], 'dsh');
});

test('a Review\'s pending launch sits beside an Attempt\'s pending launch for the same Ticket', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addAttempt(env, 'att_done');
  await env.planLaunch();

  const ui = await env.startUi();
  assert.equal((await ui.postJson('api/review', { attempt: 'att_done' })).status, 200);

  const kinds = env.readPendingLaunches().map((launch) => launch['kind']).sort();
  assert.deepEqual(kinds, ['implement', 'review']);
});

test('launching a Review for an Attempt that is not reviewable is refused', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addAttempt(env, 'att_merged', { pr: 'merged' });
  addAttempt(env, 'att_running_merged', { open: true, pr: 'merged' });
  addAttempt(env, 'att_reviewed');
  addReview(env, 'att_reviewed');
  addAttempt(env, 'att_done');

  const ui = await env.startUi();
  for (const body of [
    { attempt: 'att_merged' },
    { attempt: 'att_running_merged' },
    { attempt: 'att_reviewed' },
    { attempt: 'att_nope' },
    { attempt: 42 },
    { attempt: 'att_done', tier: 'nope' },
  ]) {
    const result = await ui.postJson('api/review', body);
    assert.equal(result.status, 400, JSON.stringify(body));
  }
  assert.deepEqual(env.readPendingLaunches(), []);
  assert.deepEqual(orcaCalls(env, 'agent', 'launch'), []);
});

/** A done Attempt made the real way: planned, run through the wrapper and ended at the menu. */
async function doneAttempt(env: TestEnv): Promise<string> {
  await env.planLaunch();
  const result = await env.runWrapper({ args: ['--prefill', '/implement 42'] });
  assert.equal(result.code, 0, result.output);
  const started = env.events().find((event) => event['type'] === 'attempt.started');
  return String(started?.['attempt']);
}

async function launchReview(env: TestEnv, attempt: string, tier?: string): Promise<void> {
  const ui = await env.startUi();
  const launched = await ui.postJson('api/review', { attempt, ...(tier === undefined ? {} : { tier }) });
  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  await ui.stop();
}

function claudeLaunches(env: TestEnv): StubCall[] {
  return env.logs('claude').filter((call) => !call.argv.includes('--version'));
}

test('the wrapper records a Review linked to its Attempt, runs its Route and ends it on exit with no end menu', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const attempt = await doneAttempt(env);
  await launchReview(env, attempt, 'opus-medium');
  // A new Attempt planned for the same Ticket waits for its own worktree, untouched by the Review.
  await env.planLaunch();

  const before = claudeLaunches(env).length;
  const result = await env.runWrapper({ args: ['--prefill', '/review 42'], endMenuKeys: [] });

  assert.equal(result.code, 0, result.output);
  assert.doesNotMatch(result.output, /\[d\]one/, 'a Review shows no end menu');

  const started = env.events().filter((event) => event['type'] === 'review.started');
  assert.equal(started.length, 1);
  const review = started[0]!;
  assert.equal(review['attempt'], attempt);
  assert.match(String(review['review']), /^rev_/);
  assert.equal(review['tier'], 'opus-medium');
  assert.equal(review['override'], true);
  assert.deepEqual(review['route'], { ...OPUS_MEDIUM, harnessVersion: '2.1.328' });
  assert.deepEqual((review['router'] as { pick: { tier: string } }).pick.tier, 'sonnet-high');
  assert.equal(review['worktree'], env.worktree);
  assert.deepEqual(review['ticket'], { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' });
  assert.equal(env.events().filter((event) => event['type'] === 'attempt.started').length, 1, 'a Review is not an Attempt');

  const launches = claudeLaunches(env).slice(before);
  assert.equal(launches.length, 1);
  const argv = launches[0]!.argv;
  assert.equal(argv[argv.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.equal(argv[argv.indexOf('--effort') + 1], 'medium');
  assert.equal(argv[argv.indexOf('--prefill') + 1], '/review 42');

  const ended = env.events().filter((event) => event['type'] === 'review.ended');
  assert.deepEqual(
    ended.map((event) => ({ review: event['review'], via: event['via'], exitCode: event['exitCode'] })),
    [{ review: review['review'], via: 'exit', exitCode: 0 }],
  );
  assert.deepEqual(
    env.readPendingLaunches().map((launch) => launch['kind']),
    ['implement'],
    'the Review consumed its own record and left the Attempt\'s',
  );

  const ui = await env.startUi();
  const recent = (await ui.getJson('api/recent')).body as { attempts: AttemptRow[] };
  assert.match(recent.attempts.find((row) => row.id === attempt)?.review.reason ?? '', /already has a Review/);
});

/** The PR a Review opened on the Attempt's branch, as `gh` lists it. */
const OPENED_PR = {
  number: 61,
  url: 'https://github.com/acme/widgets/pull/61',
  state: 'OPEN',
  mergedAt: null,
  mergeCommit: null,
  commits: [],
};

/** The Ticket's card on the Project board, read without a Refresh. */
async function boardCard(env: TestEnv): Promise<{ stage: string; prLink: unknown }> {
  env.setIssues([
    {
      number: 42,
      title: 'Build the widget',
      url: 'https://github.com/acme/widgets/issues/42',
      labels: [{ name: 'ready-for-agent' }],
      blockedBy: { nodes: [], totalCount: 0 },
    },
  ]);
  const ui = await env.startUi();
  const board = (await ui.getJson('api/board?repo=acme/widgets')).body as { tickets: Array<{ stage: string; prLink: unknown }> };
  await ui.stop();
  return board.tickets[0]!;
}

for (const how of ['its Harness exits', 'its tab closes'] as const) {
  test(`when a Review ends because ${how}, its Attempt's PR is collected and the Ticket reaches PR open`, async (t) => {
    const env = createTestEnv();
    t.after(() => env.cleanup());
    const attempt = await doneAttempt(env);
    await launchReview(env, attempt);
    // The Review opens the PR while it runs.
    env.setPrs([OPENED_PR]);

    if (how === 'its tab closes') {
      const session = env.startWrapper({ args: ['--prefill', '/review 42'], env: { STUB_CLAUDE_HANG: '1' } });
      await session.waitFor(/claude stub running/);
      session.signal('SIGHUP');
      assert.equal((await session.exited).code, 129);
    } else {
      const result = await env.runWrapper({ args: ['--prefill', '/review 42'], endMenuKeys: [] });
      assert.equal(result.code, 0, result.output);
    }

    const events = env.events();
    const ended = events.findIndex((event) => event['type'] === 'review.ended');
    const collected = events.slice(ended + 1).find((event) => event['type'] === 'attempt.observed');
    assert.equal(collected?.['attempt'], attempt, 'the Attempt is collected after its Review ends');
    const card = await boardCard(env);
    assert.equal(card.stage, 'pr-open');
    assert.deepEqual(card.prLink, { number: 61, url: 'https://github.com/acme/widgets/pull/61' });
  });
}

test('a Review launched on an in-flight Attempt ends that Attempt as done first, via review', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addAttempt(env, 'att_running', { open: true });
  await env.planLaunch();

  await launchReview(env, 'att_running');
  assert.deepEqual(
    env.events().filter((event) => event['type'] === 'attempt.ended').map((event) => event['via']),
    ['review'],
    'the launch ends the Attempt, before the Review\'s tab starts',
  );
  const result = await env.runWrapper({ args: ['--prefill', '/review 42'], endMenuKeys: [] });
  assert.equal(result.code, 0, result.output);

  const events = env.events();
  const ended = events.findIndex((event) => event['type'] === 'attempt.ended' && event['attempt'] === 'att_running');
  const started = events.findIndex((event) => event['type'] === 'review.started');
  assert.ok(ended >= 0 && started >= 0, 'both were recorded');
  assert.ok(ended < started, 'the Attempt ends before its Review starts');
  assert.equal(events[ended]!['reason'], 'done');
  assert.equal(events[ended]!['via'], 'review');
  assert.equal(events.filter((event) => event['type'] === 'attempt.ended').length, 1, 'ended once');
});

test('a failed Review launch leaves an in-flight Attempt in flight', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addAttempt(env, 'att_running', { open: true });

  const ui = await env.startUi({ env: { STUB_ORCA_LAUNCH_FAIL: '1' } });
  const result = await ui.postJson('api/review', { attempt: 'att_running' });

  assert.notEqual(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(env.events().filter((event) => event['type'] === 'attempt.ended'), []);
  assert.deepEqual(env.readPendingLaunches(), []);
});

test('closing a Review\'s tab records its end without an end menu', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const attempt = await doneAttempt(env);
  await launchReview(env, attempt);

  const session = env.startWrapper({ args: ['--prefill', '/review 42'], env: { STUB_CLAUDE_HANG: '1' } });
  await session.waitFor(/claude stub running/);
  session.signal('SIGHUP');
  const result = await session.exited;

  assert.equal(result.code, 129, result.output);
  const review = env.events().find((event) => event['type'] === 'review.started');
  assert.equal(review?.['attempt'], attempt);
  const ended = env.events().filter((event) => event['type'] === 'review.ended');
  assert.deepEqual(
    ended.map((event) => ({ review: event['review'], via: event['via'] })),
    [{ review: review?.['review'], via: 'sighup' }],
  );
  assert.equal(env.events().filter((event) => event['type'] === 'attempt.ended').length, 1, 'the Attempt\'s end is untouched');
});

test('a second Review launch is refused while the first is still waiting for its tab', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  addAttempt(env, 'att_done');

  const ui = await env.startUi();
  assert.equal((await ui.postJson('api/review', { attempt: 'att_done' })).status, 200);
  const second = await ui.postJson('api/review', { attempt: 'att_done', tier: 'opus-medium' });

  assert.equal(second.status, 400, JSON.stringify(second.body));
  assert.match((second.body as { error: string }).error, /already waiting/);
  assert.equal(orcaCalls(env, 'agent', 'launch').length, 1);
  assert.equal(env.readPendingLaunches()[0]?.['tier'], 'sonnet-high', 'the first record is kept');
});
