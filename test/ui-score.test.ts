import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTestEnv, type TestEnv } from './helpers/harness.js';

function ghWrites(env: TestEnv): string[][] {
  return env
    .logs('gh')
    .map((call) => call.argv)
    .filter((argv) => argv[0] === 'label' || (argv[0] === 'issue' && argv[1] === 'edit'));
}

async function postScore(env: TestEnv, body: unknown, stubs: Record<string, string> = {}) {
  const ui = await env.startUi({ env: stubs });
  const result = await ui.postJson('api/score', body);
  await ui.stop();
  return result;
}

const SCORE = { repo: 'acme/widgets', issue: 42, size: 'M', verifiable: false };

test('scoring a Ticket writes both labels onto its issue, creating any the repo lacks', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setIssue({ labels: [{ name: 'ready-for-agent' }] });

  const result = await postScore(env, SCORE);

  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body, SCORE);
  assert.deepEqual(ghWrites(env), [
    ['label', 'create', 'size:m', '--repo', 'acme/widgets'],
    ['label', 'create', 'verifiable:no', '--repo', 'acme/widgets'],
    ['issue', 'edit', '42', '--repo', 'acme/widgets', '--add-label', 'size:m,verifiable:no'],
  ]);
});

test('a label the issue already has is kept, or taken off when the score changes it', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setIssue({ labels: [{ name: 'Size:S' }, { name: 'bug' }] });

  const changed = await postScore(env, SCORE, { STUB_GH_LABELS_EXIST: '1' });
  env.setIssue({ labels: [{ name: 'size:m' }] });
  const kept = await postScore(env, SCORE);

  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.deepEqual(
    ghWrites(env).filter((argv) => argv[0] === 'issue'),
    [
      ['issue', 'edit', '42', '--repo', 'acme/widgets', '--add-label', 'size:m,verifiable:no', '--remove-label', 'Size:S'],
      ['issue', 'edit', '42', '--repo', 'acme/widgets', '--add-label', 'verifiable:no'],
    ],
  );
});

test('scoring changes nothing recorded about the Attempt', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setIssue({ labels: [] });
  env.appendEvent({
    v: 1,
    id: 'evt_started',
    ts: '2026-11-22T09:30:00Z',
    type: 'attempt.started',
    attempt: 'att_one',
    kind: 'implement',
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    tier: 'sonnet-high',
    route: { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high', harnessVersion: null },
    tags: ['unscored'],
  });
  const before = env.events();

  const result = await postScore(env, SCORE);

  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(env.events(), before);
});

test('a score the server cannot write as asked is refused before gh runs', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const ui = await env.startUi();
  for (const body of [
    { ...SCORE, repo: 'nope' },
    { ...SCORE, issue: '42' },
    { ...SCORE, size: 'XL' },
    { ...SCORE, size: null },
    { ...SCORE, verifiable: 'yes' },
    { ...SCORE, verifiable: null },
  ]) {
    assert.equal((await ui.postJson('api/score', body)).status, 400, JSON.stringify(body));
  }
  await ui.stop();
  assert.deepEqual(env.logs('gh'), []);
});

test('a failed label write is reported to the page', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setIssue({ labels: [] });

  const result = await postScore(env, SCORE, { STUB_GH_EDIT_FAIL: '1' });

  assert.equal(result.status, 502);
  assert.match((result.body as { error: string }).error, /size:m/);
});
