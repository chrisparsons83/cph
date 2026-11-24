import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { createTestEnv, type TestEnv } from './helpers/harness.js';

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
    append(env, 'attempt.ended', ago(1.9), { attempt: id, via: 'menu', reason: 'done', routeAgain: null, blame: null, ...end });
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
