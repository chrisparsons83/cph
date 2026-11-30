import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTestEnv, type TestEnv } from './helpers/harness.js';

/** A timestamp a few minutes back, so an Attempt ended now stays inside the Recent window whatever the date. */
function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

interface Event {
  type: string;
  attempt?: string;
  [field: string]: unknown;
}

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

/** Seeds an implement Attempt on issue 42 in the test worktree, on the given Tier. */
function seedStarted(env: TestEnv, attempt: string, tier: string | null = 'haiku-high'): void {
  env.appendEvent({
    v: 1,
    id: `evt_${attempt}`,
    ts: minutesAgo(120),
    type: 'attempt.started',
    attempt,
    phase: 'build',
    kind: 'implement',
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    worktree: env.worktree,
    tier,
    route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high', harnessVersion: null },
  });
}

function seedEnded(env: TestEnv, attempt: string, via: string, reason: string | null): void {
  env.appendEvent({
    v: 1,
    id: `evt_end_${attempt}`,
    ts: minutesAgo(90),
    type: 'attempt.ended',
    attempt,
    via,
    reason,
    routeAgain: null,
    blame: null,
  });
}

function eventsOf(env: TestEnv): Event[] {
  return env.events() as Event[];
}

test('done from the page ends the Attempt via page with the optional answers', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one');

  const ui = await env.startUi();
  const ended = await ui.postJson('api/end', { attempt: 'att_one', reason: 'done', routeAgain: true, blame: null });

  assert.equal(ended.status, 200, JSON.stringify(ended.body));
  const [, end, ...rest] = eventsOf(env);
  assert.equal(rest.length, 0);
  assert.equal(end?.type, 'attempt.ended');
  assert.equal(end?.attempt, 'att_one');
  assert.equal(end?.['via'], 'page');
  assert.equal(end?.['reason'], 'done');
  assert.equal(end?.['routeAgain'], true);
  assert.equal(end?.['blame'], null);

  const inFlight = (await ui.getJson('api/in-flight')).body as { attempts: unknown[] };
  assert.deepEqual(inFlight.attempts, []);
});

test('abandon from the page records the Blame, and an ended or unknown Attempt is refused', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one');

  const ui = await env.startUi();
  const abandoned = await ui.postJson('api/end', { attempt: 'att_one', reason: 'abandoned', blame: 'spec' });
  assert.equal(abandoned.status, 200, JSON.stringify(abandoned.body));
  const end = eventsOf(env).at(-1);
  assert.equal(end?.['via'], 'page');
  assert.equal(end?.['reason'], 'abandoned');
  assert.equal(end?.['blame'], 'spec');
  assert.equal(end?.['routeAgain'], null);

  const again = await ui.postJson('api/end', { attempt: 'att_one', reason: 'done' });
  assert.equal(again.status, 400);
  assert.match(String((again.body as { error: string }).error), /already ended/);
  for (const body of [
    { attempt: 'att_nope', reason: 'done' },
    { attempt: 'att_one', reason: 'escalated' },
    { attempt: 'att_one', reason: 'done', blame: 'luck' },
  ]) {
    assert.equal((await ui.postJson('api/end', body)).status, 400, JSON.stringify(body));
  }
  assert.equal(eventsOf(env).length, 2, 'refusals write nothing');
});

test('escalate from the page starts the next Tier in Orca with the note, then ends the Attempt via page', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  withWidgetsProject(env);
  seedStarted(env, 'att_one', 'haiku-high');

  const ui = await env.startUi();
  const escalated = await ui.postJson('api/escalate', { attempt: 'att_one', note: 'edge case keeps failing' });

  assert.equal(escalated.status, 200, JSON.stringify(escalated.body));
  assert.deepEqual(escalated.body, { attempt: 'att_one', fromTier: 'haiku-high', toTier: 'sonnet-high', key: 'acme/widgets#42' });
  const end = eventsOf(env).at(-1);
  assert.equal(end?.type, 'attempt.ended');
  assert.equal(end?.['via'], 'page');
  assert.equal(end?.['reason'], 'escalated');

  const [launch] = env.readPendingLaunches();
  assert.equal(launch?.['tier'], 'sonnet-high');
  assert.equal(launch?.['prevAttempt'], 'att_one');
  assert.match(String(launch?.['prompt']), /edge case keeps failing/);

  const create = env.logs('orca-ide').find((call) => call.argv[0] === 'worktree' && call.argv[1] === 'create');
  assert.ok(create, 'Orca was asked for the next worktree');
  assert.deepEqual(create.argv.slice(2, 5), ['--repo', 'id:r1', '--activate']);
});

test('escalate from the page takes a chosen higher Tier', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  withWidgetsProject(env);
  seedStarted(env, 'att_one', 'haiku-high');

  const ui = await env.startUi();
  const escalated = await ui.postJson('api/escalate', { attempt: 'att_one', to: 'opus-medium' });

  assert.equal(escalated.status, 200, JSON.stringify(escalated.body));
  assert.equal((escalated.body as { toTier: string }).toTier, 'opus-medium');
  assert.deepEqual(env.readPendingLaunches()[0]?.['escalation'], { fromTier: 'haiku-high', toTier: 'opus-medium' });
});

test('escalating at Opus-high is refused on the page and writes nothing', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  withWidgetsProject(env);
  seedStarted(env, 'att_one', 'opus-high');

  const ui = await env.startUi();
  const refused = await ui.postJson('api/escalate', { attempt: 'att_one' });

  assert.equal(refused.status, 400);
  assert.match(String((refused.body as { error: string }).error), /opus-high is the top Tier/);
  assert.equal(eventsOf(env).length, 1);
  assert.deepEqual(env.readPendingLaunches(), []);

  const lower = await ui.postJson('api/escalate', { attempt: 'att_one', to: 'haiku-high' });
  assert.equal(lower.status, 400);
  const unknown = await ui.postJson('api/escalate', { attempt: 'att_one', to: 'gpt-9' });
  assert.equal(unknown.status, 400);
});

test('the in-flight list says where each Attempt can escalate to, or why not', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_sonnet', 'sonnet-high');
  seedStarted(env, 'att_top', 'opus-high');

  const ui = await env.startUi();
  const { attempts } = (await ui.getJson('api/in-flight')).body as { attempts: Array<{ id: string; escalation: unknown }> };

  assert.deepEqual(attempts.find((row) => row.id === 'att_sonnet')?.escalation, {
    refused: null,
    tiers: ['opus-medium', 'opus-high'],
  });
  const top = attempts.find((row) => row.id === 'att_top')?.escalation as { refused: string; tiers: string[] };
  assert.match(top.refused, /opus-high is the top Tier/);
  assert.deepEqual(top.tiers, []);
});

test('the mark form writes attempt.annotated with the fields given and nothing else', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_one');
  seedEnded(env, 'att_one', 'sighup', null);

  const ui = await env.startUi();
  const marked = await ui.postJson('api/mark', {
    attempt: 'att_one',
    endReason: 'done',
    routeAgain: false,
    blame: 'environment',
    note: '  flaky test runner  ',
  });

  assert.equal(marked.status, 200, JSON.stringify(marked.body));
  const { v, id, ts, ...annotated } = eventsOf(env).at(-1) ?? { type: '' };
  assert.ok(v && id && ts);
  assert.deepEqual(annotated, {
    type: 'attempt.annotated',
    attempt: 'att_one',
    endReason: 'done',
    routeAgain: false,
    blame: 'environment',
    note: 'flaky test runner',
  });

  const partial = await ui.postJson('api/mark', { attempt: 'att_one', blame: 'route', note: '' });
  assert.equal(partial.status, 200, JSON.stringify(partial.body));
  const { v: _v, id: _id, ts: _ts, ...second } = eventsOf(env).at(-1) ?? { type: '' };
  assert.deepEqual(second, { type: 'attempt.annotated', attempt: 'att_one', blame: 'route' });

  for (const body of [
    { attempt: 'att_one' },
    { attempt: 'att_nope', endReason: 'done' },
    { attempt: 'att_one', endReason: 'finished' },
    { attempt: 'att_one', routeAgain: 'yes' },
  ]) {
    assert.equal((await ui.postJson('api/mark', body)).status, 400, JSON.stringify(body));
  }
  assert.equal(eventsOf(env).length, 4, 'refused marks write nothing');
});

test('an Attempt ended by closing the tab is flagged for the mark form until it has an end reason', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_closed');
  seedEnded(env, 'att_closed', 'sighup', null);
  seedStarted(env, 'att_done');
  seedEnded(env, 'att_done', 'page', 'done');

  const ui = await env.startUi();
  const recent = async () =>
    ((await ui.getJson('api/recent')).body as { attempts: Array<{ id: string; needsMark: boolean }> }).attempts;

  const before = await recent();
  assert.equal(before.find((row) => row.id === 'att_closed')?.needsMark, true);
  assert.equal(before.find((row) => row.id === 'att_done')?.needsMark, false);

  await ui.postJson('api/mark', { attempt: 'att_closed', endReason: 'abandoned' });
  assert.equal((await recent()).find((row) => row.id === 'att_closed')?.needsMark, false);
});

test('an Attempt ended by an annotation alone is ended on the page, not in flight', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedStarted(env, 'att_marked');

  const ui = await env.startUi();
  const marked = await ui.postJson('api/mark', {
    attempt: 'att_marked',
    endReason: 'done',
    blame: 'route',
    note: 'ended outside the end menu',
  });
  assert.equal(marked.status, 200, JSON.stringify(marked.body));

  const inFlight = (await ui.getJson('api/in-flight')).body as { attempts: Array<{ id: string }> };
  assert.deepEqual(inFlight.attempts, [], 'the marked Attempt is not in flight');

  interface Row {
    id: string;
    inFlight: boolean;
    endedAt: string | null;
    endReason: string | null;
    escalation: unknown;
    needsMark: boolean;
    routeAgain: boolean | null;
    blame: string | null;
    note: string | null;
  }
  const recent = (await ui.getJson('api/recent')).body as { attempts: Row[] };
  const row = recent.attempts.find((attempt) => attempt.id === 'att_marked');
  assert.ok(row, 'the marked Attempt is in Recent');
  assert.equal(row.inFlight, false, 'the projection ends an Attempt its annotation ended');
  assert.equal(row.endedAt, null, 'the log has no end event for it');
  assert.equal(row.escalation, null, 'an ended Attempt has nowhere to escalate');
  assert.equal(row.needsMark, false);
  // The mark form starts from the recorded end.
  assert.equal(row.endReason, 'done');
  assert.equal(row.routeAgain, null);
  assert.equal(row.blame, 'route');
  assert.equal(row.note, 'ended outside the end menu');
});
