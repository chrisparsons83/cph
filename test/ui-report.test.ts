import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTestEnv, type TestEnv } from './helpers/harness.js';

const DAY = 24 * 60 * 60 * 1000;
const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };
const OPUS = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-opus-5-5', effort: 'medium' };

let seq = 0;
function ago(days: number): string {
  return new Date(Date.now() - days * DAY).toISOString();
}

function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_${seq}`, ts, type, ...body });
}

function start(env: TestEnv, attempt: string, issue: number, ts: string, patch: Record<string, unknown> = {}): void {
  append(env, 'attempt.started', ts, {
    attempt,
    ticket: { repo: 'acme/widgets', issue, key: `acme/widgets#${issue}` },
    phase: 'build',
    spec: { title: `Ticket ${issue}`, bodySha256: 'x', issueUpdatedAt: ts },
    route: SONNET,
    tier: 'sonnet-high',
    ladderVersion: 1,
    router: { size: 'M', verifiable: false, source: 'label', pick: { tier: 'sonnet-high', route: SONNET } },
    tags: [],
    prevAttempt: null,
    escalation: null,
    ...patch,
  });
}

function end(env: TestEnv, attempt: string, ts: string, patch: Record<string, unknown> = {}): void {
  append(env, 'attempt.ended', ts, { attempt, via: 'menu', reason: 'done', blame: null, ...patch });
}

interface ReportBody {
  window: { days: number };
  ladderVersion: number;
  needsYou: Array<{ reason: string; attempt: string }>;
  tiers: Array<{ name: string; attempts: number }>;
  offLadder: unknown[];
  grader: { runs: number };
  planning: { sessions: number };
  tickets: Array<{
    ticket: string;
    title: string | null;
    score: { size: string | null; verifiable: boolean | null; unscored: boolean };
    path: Array<{ attempt: string; rowName: string; grade: string | null }>;
    winning: { attempt: string } | null;
  }>;
}

test('the report API returns the report model over the last 7 days, or the days asked for', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_old', 1, ago(10), { router: { size: null, verifiable: null, source: 'default', pick: { tier: 'sonnet-high', route: SONNET } } });
  end(env, 'att_old', ago(10));
  start(env, 'att_esc', 2, ago(3));
  end(env, 'att_esc', ago(3), { reason: 'escalated', via: 'cph escalate' });
  start(env, 'att_win', 2, ago(2.5), {
    route: OPUS,
    tier: 'opus-medium',
    prevAttempt: 'att_esc',
    escalation: { fromTier: 'sonnet-high', toTier: 'opus-medium' },
  });
  end(env, 'att_win', ago(2));
  start(env, 'att_tab', 4, ago(1));
  end(env, 'att_tab', ago(1), { via: 'sighup', reason: null });

  const ui = await env.startUi();
  const week = await ui.getJson('api/report');
  assert.equal(week.status, 200, JSON.stringify(week.body));
  const report = week.body as ReportBody;

  assert.equal(report.window.days, 7);
  assert.equal(report.ladderVersion, 1);
  assert.deepEqual(report.needsYou.map((item) => [item.reason, item.attempt]), [
    ['unmarked', 'att_tab'],
    ['review', 'att_old'],
    ['review', 'att_win'],
  ]);
  assert.equal(report.tiers.find((tier) => tier.name === 'sonnet-high')?.attempts, 2);
  assert.equal(report.grader.runs, 0);
  assert.equal(report.planning.sessions, 0);

  assert.deepEqual(report.tickets.map((ticket) => ticket.ticket), ['acme/widgets#2', 'acme/widgets#4']);
  const [two] = report.tickets;
  assert.equal(two?.title, 'Ticket 2', 'the Ticket title comes from the Attempt that recorded it');
  assert.deepEqual(two?.score, { size: 'M', verifiable: false, unscored: false });
  assert.deepEqual(two?.path, [
    { attempt: 'att_esc', rowName: 'sonnet-high', grade: 'failed' },
    { attempt: 'att_win', rowName: 'opus-medium', grade: null },
  ]);
  assert.equal(two?.winning?.attempt, 'att_win');

  const month = (await ui.getJson('api/report?days=30')).body as ReportBody;
  assert.equal(month.window.days, 30);
  const old = month.tickets.find((ticket) => ticket.ticket === 'acme/widgets#1');
  assert.equal(old?.title, 'Ticket 1');
  assert.deepEqual(old?.score, { size: null, verifiable: null, unscored: true });
});

test('the report API refuses a window that is not a positive number of days', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const ui = await env.startUi();
  for (const days of ['0', '-3', 'week']) {
    const response = await ui.getJson(`api/report?days=${days}`);
    assert.equal(response.status, 400, `days=${days}`);
  }
});

test('old end and annotation events that carry route again still render the report', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_old', 7, ago(2));
  end(env, 'att_old', ago(1.9), { reason: 'abandoned', routeAgain: true, blame: 'spec' });
  append(env, 'attempt.annotated', ago(1.8), { attempt: 'att_old', routeAgain: false });

  const ui = await env.startUi();
  const response = await ui.getJson('api/report');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const report = response.body as ReportBody;
  assert.deepEqual(report.tickets.map((ticket) => ticket.ticket), ['acme/widgets#7']);
  assert.doesNotMatch(JSON.stringify(report), /routeAgain/);
});
