import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { createTestEnv, type TestEnv, type UiServer } from './helpers/harness.js';

const DAY = 24 * 60 * 60 * 1000;
const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };

let seq = 0;
function ago(days: number): string {
  return new Date(Date.now() - days * DAY).toISOString();
}

function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_g${seq}`, ts, type, ...body });
}

/**
 * An Attempt in its own worktree with a transcript, collected before it ends as the wrapper
 * collects it right after the end menu: a Settled Attempt is not swept again.
 */
async function attempt(
  env: TestEnv,
  id: string,
  issue: number,
  end: Record<string, unknown> | null,
  said = `working on ticket ${issue}`,
): Promise<void> {
  const worktree = `${env.worktree}-${id}`;
  append(env, 'attempt.started', ago(2), {
    attempt: id,
    ticket: { repo: 'acme/widgets', issue, key: `acme/widgets#${issue}` },
    phase: 'build',
    kind: 'implement',
    spec: { title: `Ticket ${issue}`, bodySha256: 'x', issueUpdatedAt: ago(3) },
    worktree,
    branch: `issue-${issue}`,
    route: SONNET,
    tier: 'sonnet-high',
    ladderVersion: 1,
    router: { size: 'M', verifiable: false, source: 'label', pick: { tier: 'sonnet-high', route: SONNET } },
    tags: [],
    prevAttempt: null,
    escalation: null,
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: id, claudeConfigDir: env.claudeConfig },
  });
  new SessionFixture(env.claudeConfig, worktree).human(ago(1.99), `build ticket ${issue}`).said(ago(1.98), said).write();
  await env.runCli(['collect']);
  if (end !== null) {
    append(env, 'attempt.ended', ago(1.9), { attempt: id, via: 'menu', reason: 'done', blame: null, ...end });
  }
}

/** A `claude -p --output-format json` result, shaped like Claude Code's. */
function printResult(verdict: Record<string, unknown>, cost = 0.02): Record<string, unknown> {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: `sess-${String(verdict['reason']).slice(0, 8)}`,
    total_cost_usd: cost,
    result: JSON.stringify(verdict),
    structured_output: verdict,
    usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 500, output_tokens: 40 },
    modelUsage: {
      'claude-sonnet-5-5': {
        inputTokens: 10,
        outputTokens: 40,
        cacheReadInputTokens: 500,
        cacheCreationInputTokens: 1000,
        costUSD: cost,
      },
    },
  };
}

test('cph grade writes one Grader verdict per gradable Attempt and one grader.run for the batch', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await attempt(env, 'att_esc', 1, { reason: 'escalated' }, 'I could not get the migration to run');
  await attempt(env, 'att_aband', 2, { reason: 'abandoned', blame: 'spec' }, 'the spec never said which table');
  // Done with no merged PR, still in flight, and ended without a reason: none can be graded yet.
  await attempt(env, 'att_done', 3, {});
  await attempt(env, 'att_open', 4, null);
  await attempt(env, 'att_tab', 5, { reason: null, via: 'sighup' });
  env.setClaudePrint([
    { match: 'acme/widgets#1', output: printResult({ grade: 'failed', blame: 'environment', reason: 'migrations tool missing', confidence: 'high' }) },
    { match: 'acme/widgets#2', output: printResult({ grade: 'failed', blame: 'spec', reason: 'spec left the table open', confidence: 'low' }, 0.03) },
  ]);

  const result = await env.runCli(['grade']);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /Graded 2 Attempts/);

  const calls = env.claudePrintCalls();
  assert.equal(calls.length, 2);
  for (const call of calls) {
    const flag = (name: string): string | undefined => call.argv[call.argv.indexOf(name) + 1];
    assert.ok(call.argv.includes('-p'));
    assert.equal(flag('--model'), 'claude-sonnet-5-5');
    assert.equal(flag('--effort'), 'medium');
    assert.equal(flag('--output-format'), 'json');
    const schema = JSON.parse(flag('--json-schema') ?? '{}') as { properties: Record<string, unknown> };
    assert.deepEqual(Object.keys(schema.properties).sort(), ['blame', 'confidence', 'grade', 'reason']);
    // The grader's own session must never land in a worktree the collector reads.
    assert.ok(!call.cwd.startsWith(env.worktree), call.cwd);
  }
  const prompt = calls.find((call) => call.stdin.includes('acme/widgets#1'))?.stdin ?? '';
  assert.match(prompt, /build ticket 1/);
  assert.match(prompt, /I could not get the migration to run/);
  assert.match(prompt, /escalated/);

  const verdicts = env.events().filter((event) => event['type'] === 'grader.verdict');
  const run = env.events().filter((event) => event['type'] === 'grader.run');
  assert.equal(run.length, 1);
  const runId = run[0]?.['run'];
  assert.deepEqual(
    verdicts.map(({ attempt: id, run: r, grade, blame, reason, confidence, promptVersion }) => ({ id, r, grade, blame, reason, confidence, promptVersion })),
    [
      { id: 'att_esc', r: runId, grade: 'failed', blame: 'environment', reason: 'migrations tool missing', confidence: 'high', promptVersion: 1 },
      { id: 'att_aband', r: runId, grade: 'failed', blame: 'spec', reason: 'spec left the table open', confidence: 'low', promptVersion: 1 },
    ],
  );
  for (const verdict of verdicts) {
    assert.match(String(verdict['transcriptSha256']), /^[0-9a-f]{64}$/);
  }

  assert.deepEqual(run[0]?.['route'], { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'medium' });
  assert.equal(run[0]?.['promptVersion'], 1);
  assert.deepEqual(run[0]?.['attempts'], ['att_esc', 'att_aband']);
  assert.ok(Math.abs(Number(run[0]?.['notionalCostUSD']) - 0.05) < 1e-9);
  const tokens = run[0]?.['tokens'] as Array<Record<string, unknown>>;
  assert.deepEqual(
    tokens.map(({ model, inputMiss, inputHit, cacheWrite, output }) => ({ model, inputMiss, inputHit, cacheWrite, output })),
    [{ model: 'claude-sonnet-5-5', inputMiss: 20, inputHit: 1000, cacheWrite: 2000, output: 80 }],
  );
  assert.ok('quota' in (run[0] ?? {}));
});

test('cph grade skips Attempts already graded at the current prompt version', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await attempt(env, 'att_esc', 1, { reason: 'escalated' });
  env.setClaudePrint([{ output: printResult({ grade: 'failed', blame: 'route', reason: 'gave up', confidence: 'high' }) }]);

  assert.equal((await env.runCli(['grade'])).code, 0);
  const again = await env.runCli(['grade']);
  assert.equal(again.code, 0, again.output);
  assert.match(again.output, /Nothing to grade/);
  assert.equal(env.claudePrintCalls().length, 1);
  assert.equal(env.events().filter((event) => event['type'] === 'grader.run').length, 1);
});

test('cph grade keeps the verdicts it got when one call fails, and exits non-zero', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await attempt(env, 'att_ok', 1, { reason: 'escalated' });
  await attempt(env, 'att_bad', 2, { reason: 'abandoned' });
  env.setClaudePrint([
    { match: 'acme/widgets#2', exit: 1, stderr: 'usage limit reached' },
    { output: printResult({ grade: 'failed', blame: 'route', reason: 'gave up', confidence: 'high' }) },
  ]);

  const result = await env.runCli(['grade']);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /att_bad/);
  assert.match(result.output, /usage limit reached/);
  const verdicts = env.events().filter((event) => event['type'] === 'grader.verdict');
  assert.deepEqual(verdicts.map((verdict) => verdict['attempt']), ['att_ok']);
  const run = env.events().find((event) => event['type'] === 'grader.run');
  assert.deepEqual(run?.['attempts'], ['att_ok']);
});

test('cph grade writes a grader.run for the batch even when every call fails', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await attempt(env, 'att_bad', 1, { reason: 'abandoned' });
  env.setClaudePrint([{ exit: 1, stderr: 'usage limit reached' }]);

  const result = await env.runCli(['grade']);
  assert.equal(result.code, 1, result.output);
  const runs = env.events().filter((event) => event['type'] === 'grader.run');
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0]?.['attempts'], []);
});

test('cph grade leaves the run\'s quota unmeasured when no sample landed during it', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await attempt(env, 'att_esc', 1, { reason: 'escalated' });
  // Only a reading from before the run: it would otherwise pass for both ends and read as 0 used.
  env.appendQuotaSample({ at: new Date(Date.now() - 60_000).toISOString(), sevenDay: [40, new Date(Date.now() + 86_400_000).toISOString()] });
  env.setClaudePrint([{ output: printResult({ grade: 'failed', blame: 'route', reason: 'gave up', confidence: 'high' }) }]);

  assert.equal((await env.runCli(['grade'])).code, 0);
  const run = env.events().find((event) => event['type'] === 'grader.run');
  const quota = run?.['quota'] as { fiveHour: unknown; sevenDay: unknown };
  assert.equal(quota.sevenDay, null);
  assert.equal(quota.fiveHour, null);
});

test('cph grade refuses a verdict that does not match the schema', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await attempt(env, 'att_esc', 1, { reason: 'escalated' });
  env.setClaudePrint([{ output: printResult({ grade: 'great', blame: 'route', reason: 'x', confidence: 'high' }) }]);

  const result = await env.runCli(['grade']);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /att_esc/);
  assert.deepEqual(env.events().filter((event) => event['type'] === 'grader.verdict'), []);
});

test('cph grade <attempt> grades that Attempt alone', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await attempt(env, 'att_one', 1, { reason: 'escalated' });
  await attempt(env, 'att_two', 2, { reason: 'abandoned' });
  env.setClaudePrint([{ output: printResult({ grade: 'failed', blame: 'route', reason: 'gave up', confidence: 'high' }) }]);

  const result = await env.runCli(['grade', 'att_two']);

  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /Graded 1 Attempt /);
  assert.deepEqual(env.events().filter((event) => event['type'] === 'grader.verdict').map((event) => event['attempt']), ['att_two']);
  const again = await env.runCli(['grade', 'att_two']);
  assert.equal(again.code, 0, again.output);
  assert.match(again.output, /Nothing to grade/);
  assert.equal(env.claudePrintCalls().length, 1);
});

test('cph grade <attempt> refuses an Attempt it does not know or can\'t grade yet', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await attempt(env, 'att_open', 1, null);

  for (const [id, why] of [['att_nobody', /no Attempt att_nobody/], ['att_open', /att_open can't be graded yet/]] as const) {
    const result = await env.runCli(['grade', id]);
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, why);
  }
  assert.equal((await env.runCli(['grade', 'att_open', 'att_other'])).code, 1);
  assert.deepEqual(env.claudePrintCalls(), []);
});

interface GradingStatus {
  running: { attempt: string | null; attempts: number } | null;
  failed: { attempt: string | null; message: string } | null;
}

/** Polls the page's grading status until the run it started has ended. */
async function graded(server: UiServer): Promise<GradingStatus> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const status = (await server.getJson('api/grading')).body as GradingStatus;
    if (status.running === null) return status;
    assert.ok(Date.now() < deadline, 'the grading run never ended');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('Grade all runs cph grade from the page, which stays answering while it grades', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await attempt(env, 'att_one', 1, { reason: 'escalated' });
  await attempt(env, 'att_two', 2, { reason: 'abandoned' });
  const release = join(env.root, 'release');
  env.setClaudePrint([{ output: printResult({ grade: 'failed', blame: 'route', reason: 'gave up', confidence: 'high' }), holdUntil: release }]);
  const server = await env.startUi();
  t.after(() => server.stop());

  const started = await server.postJson('api/grade', {});

  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.deepEqual(started.body, { running: { attempt: null, attempts: 2 }, failed: null });
  assert.deepEqual((await server.getJson('api/grading')).body, started.body);
  assert.equal((await server.postJson('api/grade', { attempt: 'att_one' })).status, 400, 'one run at a time');
  writeFileSync(release, '');
  assert.deepEqual(await graded(server), { running: null, failed: null });
  assert.equal(env.events().filter((event) => event['type'] === 'grader.verdict').length, 2);
  assert.equal((await server.postJson('api/grade', {})).status, 400, 'nothing left to grade');
});

test('Grade on one Attempt grades it alone, and a failed run says why', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await attempt(env, 'att_one', 1, { reason: 'escalated' });
  await attempt(env, 'att_two', 2, { reason: 'abandoned' });
  env.setClaudePrint([{ exit: 1, stderr: 'usage limit reached' }]);
  const server = await env.startUi();
  t.after(() => server.stop());
  assert.equal((await server.postJson('api/grade', { attempt: 'att_nobody' })).status, 400);

  const started = await server.postJson('api/grade', { attempt: 'att_two' });

  assert.deepEqual(started.body, { running: { attempt: 'att_two', attempts: 1 }, failed: null });
  const status = await graded(server);
  assert.equal(status.failed?.attempt, 'att_two');
  assert.match(status.failed?.message ?? '', /att_two: .*usage limit reached/);
  assert.equal(env.claudePrintCalls().length, 1);
});

test('a rebuilt cph ui waits for the page’s grading run before it restarts', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await attempt(env, 'att_one', 1, { reason: 'escalated' });
  const release = join(env.root, 'release');
  env.setClaudePrint([{ output: printResult({ grade: 'failed', blame: 'route', reason: 'gave up', confidence: 'high' }), holdUntil: release }]);
  const checkout = env.createCphCheckout();
  const server = await env.startUi({ cli: checkout.cli, env: { CPH_UI_UPDATE_DELAY_MS: '200' } });
  t.after(() => server.stop());
  const base = checkout.git(['rev-parse', 'HEAD']);
  assert.equal((await server.postJson('api/grade', {})).status, 200);

  const next = checkout.commit();
  const deadline = Date.now() + 10_000;
  while (env.logs('pnpm').length === 0) {
    assert.ok(Date.now() < deadline, 'the build never started');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await new Promise((resolve) => setTimeout(resolve, 400));

  assert.equal(((await server.getJson('api/version')).body as { version: string }).version, base, 'still the old server');
  assert.notEqual(((await server.getJson('api/grading')).body as GradingStatus).running, null, 'the run carries on');
  writeFileSync(release, '');
  for (;;) {
    const version = await server.getJson('api/version').then((response) => (response.body as { version: string }).version, () => null);
    if (version === next) break;
    assert.ok(Date.now() < deadline, 'the server never restarted');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(env.events().filter((event) => event['type'] === 'grader.verdict').length, 1, 'the run finished first');
});
