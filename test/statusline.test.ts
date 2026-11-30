import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { createTestEnv, type TestEnv } from './helpers/harness.js';

const HOUR = 60 * 60 * 1000;

/** What Claude Code pipes to a status-line command: `rate_limits` holds epoch-second resets. */
function statusInput(sessionId: string, fiveHour: number, sevenDay: number, now = Date.now(), cost?: number): string {
  return JSON.stringify({
    session_id: sessionId,
    ...(cost === undefined ? {} : { cost: { total_cost_usd: cost } }),
    model: { id: 'claude-sonnet-5-5', display_name: 'Sonnet 5.5' },
    rate_limits: {
      five_hour: { used_percentage: fiveHour, resets_at: Math.floor((now + 2 * HOUR) / 1000) },
      seven_day: { used_percentage: sevenDay, resets_at: Math.floor((now + 30 * HOUR) / 1000) },
    },
  });
}

function samples(env: TestEnv): Array<Record<string, any>> {
  const path = join(env.cphHome, 'quota.jsonl');
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, any>);
  } catch {
    return [];
  }
}

test('cph statusline appends a quota sample and prints a short status line', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const now = Date.now();

  const result = await env.runCli(['statusline'], { input: statusInput('sess-1', 23.5, 41, now) });

  assert.equal(result.code, 0);
  assert.equal(result.output.trim(), '5h 24% · 7d 41%');
  const [sample, ...rest] = samples(env);
  assert.equal(rest.length, 0);
  assert.equal(sample?.sessionId, 'sess-1');
  assert.ok(Math.abs(Date.parse(sample?.timestamp) - now) < 60_000);
  assert.deepEqual(sample?.fiveHour, { usedPct: 23.5, resetsAt: new Date(Math.floor((now + 2 * HOUR) / 1000) * 1000).toISOString() });
  assert.deepEqual(sample?.sevenDay, { usedPct: 41, resetsAt: new Date(Math.floor((now + 30 * HOUR) / 1000) * 1000).toISOString() });
});

test('cph statusline does not repeat a sample that has not changed', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const now = Date.now();

  await env.runCli(['statusline'], { input: statusInput('sess-1', 10, 20, now) });
  await env.runCli(['statusline'], { input: statusInput('sess-1', 10, 20, now) });
  assert.equal(samples(env).length, 1);

  await env.runCli(['statusline'], { input: statusInput('sess-1', 11, 20, now) });
  assert.equal(samples(env).length, 2);
});

test("cph statusline records the session's cost, appending again when only the cost has moved", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const now = Date.now();

  await env.runCli(['statusline'], { input: statusInput('sess-1', 10, 20, now, 0.5) });
  await env.runCli(['statusline'], { input: statusInput('sess-1', 10, 20, now, 0.5) });
  await env.runCli(['statusline'], { input: statusInput('sess-1', 10, 20, now, 0.75) });

  assert.deepEqual(samples(env).map((sample) => sample.sessionCostUSD), [0.5, 0.75]);
});

/**
 * Earlier samples that fit half a point per notional dollar in both windows `statusInput` names,
 * last ticking to 5h 67 and 7d 31.
 */
function fittedHistory(env: TestEnv, now: number): void {
  const reset = (hours: number): string => new Date(Math.floor((now + hours * HOUR) / 1000) * 1000).toISOString();
  [0, 1, 3, 5].forEach((cost, index) => {
    env.appendQuotaSample({
      at: new Date(now - HOUR / 2 + index * 60_000).toISOString(),
      session: 'sess-a',
      cost,
      fiveHour: [64 + index, reset(2)],
      sevenDay: [28 + index, reset(30)],
    });
  });
}

test("cph statusline adds every session's spend since the last tick to each window, to one decimal", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const now = Date.now();
  fittedHistory(env, now);
  const line = async (session: string, fiveHour: number, sevenDay: number, cost: number): Promise<string> =>
    (await env.runCli(['statusline'], { input: statusInput(session, fiveHour, sevenDay, now, cost) })).output.trim();

  assert.equal(await line('sess-b', 67, 31, 10), '5h ~67.0% · 7d ~31.0%', "a session's first sample is its baseline");
  assert.equal(await line('sess-b', 67, 31, 10.8), '5h ~67.4% · 7d ~31.4%');
  assert.equal(await line('sess-a', 67, 31, 5.8), '5h ~67.8% · 7d ~31.8%', "both sessions' spend counts");
  assert.equal(await line('sess-b', 67, 31, 30), '5h ~67.9% · 7d ~31.9%', 'never the next point before the server says so');
  assert.equal(await line('sess-b', 68, 32, 30.5), '5h ~68.0% · 7d ~32.0%');
  assert.equal(await line('sess-idle', 66, 30, 2), '5h ~68.0% · 7d ~32.0%', 'an older reading never pulls the line back');
});

test('cph statusline exits 0 on a reset time or cost it cannot read', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const input = JSON.stringify({
    session_id: 's',
    cost: { total_cost_usd: 'lots' },
    rate_limits: {
      five_hour: { used_percentage: 5, resets_at: 1e20 },
      seven_day: { used_percentage: 6, resets_at: Math.floor(Date.now() / 1000) + 3600 },
    },
  });

  const result = await env.runCli(['statusline'], { input });

  assert.equal(result.code, 0, result.output);
  assert.equal(result.output.trim(), '7d 6%');
});

test('cph statusline survives input it cannot use, recording nothing', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  // No subscription quota in the input (an API-key session), then input that is not JSON at all.
  const noQuota = await env.runCli(['statusline'], {
    input: JSON.stringify({ session_id: 's', model: { id: 'claude-sonnet-5-5', display_name: 'Sonnet 5.5' } }),
  });
  const garbage = await env.runCli(['statusline'], { input: 'not json' });

  assert.equal(noQuota.code, 0);
  assert.equal(noQuota.output.trim(), 'Sonnet 5.5', 'the model stands in when there is no quota to show');
  assert.equal(garbage.code, 0);
  assert.equal(garbage.output.trim(), '');
  assert.equal(samples(env).length, 0);
});

test('cph statusline prints a status line even when only one window is known', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const input = JSON.stringify({
    session_id: 's',
    rate_limits: { five_hour: { used_percentage: 5, resets_at: Math.floor(Date.now() / 1000) + 3600 } },
  });

  const result = await env.runCli(['statusline'], { input });

  assert.equal(result.output.trim(), '5h 5%');
  assert.equal(samples(env)[0]?.sevenDay, null);
});
