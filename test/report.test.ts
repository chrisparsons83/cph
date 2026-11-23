import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { createTestEnv, type TestEnv } from './helpers/harness.js';

const DAY = 24 * 60 * 60 * 1000;
const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };
const OPUS = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-opus-5-5', effort: 'medium' };
const HAIKU = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-haiku-5-5', effort: 'high' };

let seq = 0;
function ago(days: number): string {
  return new Date(Date.now() - days * DAY).toISOString();
}

function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_${seq}`, ts, type, ...body });
}

function start(
  env: TestEnv,
  attempt: string,
  issue: number,
  ts: string,
  patch: Record<string, unknown> = {},
): void {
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
  append(env, 'attempt.ended', ts, { attempt, via: 'menu', reason: 'done', routeAgain: null, blame: null, ...patch });
}

/** One week of Attempts across Tiers, one Off-Ladder, one closed tab and one outside the window. */
function seed(env: TestEnv): void {
  start(env, 'att_old', 1, ago(10));
  end(env, 'att_old', ago(10));

  start(env, 'att_esc', 2, ago(3));
  end(env, 'att_esc', ago(3), { reason: 'escalated', via: 'cph escalate' });
  start(env, 'att_win', 2, ago(3), {
    route: OPUS,
    tier: 'opus-medium',
    prevAttempt: 'att_esc',
    escalation: { fromTier: 'sonnet-high', toTier: 'opus-medium' },
  });
  end(env, 'att_win', ago(2));

  start(env, 'att_override', 3, ago(2), { route: HAIKU, tier: 'haiku-high', tags: ['override'] });
  end(env, 'att_override', ago(2), { reason: 'abandoned', blame: 'spec' });

  start(env, 'att_tab', 4, ago(1));
  end(env, 'att_tab', ago(1), { via: 'sighup', reason: null });

  start(env, 'att_open', 5, ago(0.5));

  start(env, 'att_off', 6, ago(1), {
    route: { ...SONNET, effort: 'low' },
    tier: null,
    tags: ['override', 'off-ladder'],
  });
  end(env, 'att_off', ago(1));
}

interface TierRow {
  name: string;
  attempts: number;
  viaEscalation: number;
  done: number;
  escalated: number;
  abandoned: number;
  open: number;
  unmarked: number;
  overrides: number;
  clean: number;
  assisted: number;
  failed: number;
}

interface ReportModel {
  window: { days: number; from: string; to: string };
  ladderVersion: number;
  needsYou: Array<{ attempt: string; ticket: string; closedTab: boolean; command: string }>;
  tiers: TierRow[];
  offLadder: TierRow[];
}

test('cph report --json gives the window, Ladder version, Needs you and Tier rows in Ladder order', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seed(env);

  const result = await env.runCli(['report', '--json']);
  assert.equal(result.code, 0, result.output);
  const report = JSON.parse(result.output) as ReportModel;

  assert.equal(report.window.days, 7);
  assert.equal(report.ladderVersion, 1);
  assert.deepEqual(report.needsYou.map((item) => [item.attempt, item.ticket, item.command]), [
    ['att_tab', 'acme/widgets#4', 'cph mark att_tab --reason <done|escalated|abandoned>'],
  ]);

  const row = (name: string, counts: Partial<TierRow>): TierRow => ({
    name,
    attempts: 0,
    viaEscalation: 0,
    clean: 0,
    assisted: 0,
    failed: 0,
    done: 0,
    escalated: 0,
    abandoned: 0,
    open: 0,
    unmarked: 0,
    overrides: 0,
    ...counts,
  });
  assert.deepEqual(report.tiers, [
    row('flash-high', {}),
    row('haiku-high', { attempts: 1, failed: 1, abandoned: 1, overrides: 1 }),
    row('sonnet-high', { attempts: 3, failed: 1, escalated: 1, open: 1, unmarked: 1 }),
    row('opus-medium', { attempts: 1, viaEscalation: 1, done: 1 }),
    row('opus-high', {}),
  ]);
  assert.deepEqual(report.offLadder, [
    row('claude-code claude-sonnet-5-5 low', { attempts: 1, done: 1, overrides: 1 }),
  ]);
});

test('cph report counts annotations over the end menu and drops marked Attempts from Needs you', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seed(env);
  append(env, 'attempt.annotated', ago(0.1), { attempt: 'att_tab', endReason: 'done' });

  const report = JSON.parse((await env.runCli(['report', '--json'])).output) as ReportModel;
  assert.deepEqual(report.needsYou, []);
  const sonnet = report.tiers.find((tier) => tier.name === 'sonnet-high');
  assert.equal(sonnet?.done, 1);
  assert.equal(sonnet?.unmarked, 0);
});

test('cph report lists an Attempt whose end menu was skipped in Needs you, saying how it ended', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_tab', 4, ago(1));
  end(env, 'att_tab', ago(1), { via: 'sighup', reason: null });
  start(env, 'att_skip', 7, ago(1));
  end(env, 'att_skip', ago(1), { via: 'menu', reason: null });

  const report = JSON.parse((await env.runCli(['report', '--json'])).output) as ReportModel;
  assert.deepEqual(report.needsYou.map((item) => [item.attempt, item.closedTab]), [
    ['att_tab', true],
    ['att_skip', false],
  ]);

  const text = (await env.runCli(['report'])).output;
  assert.match(text, /att_tab .*tab closed/);
  assert.match(text, /att_skip .*end menu skipped/);
});

test('cph report --days widens the window', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seed(env);

  const report = JSON.parse((await env.runCli(['report', '--json', '--days', '30'])).output) as ReportModel;
  assert.equal(report.window.days, 30);
  assert.equal(report.tiers.find((tier) => tier.name === 'sonnet-high')?.attempts, 4);
});

test('cph report prints Needs you, then the Tier table with Off-Ladder rows below a divider', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seed(env);

  const result = await env.runCli(['report']);
  assert.equal(result.code, 0, result.output);
  const text = result.output;

  assert.match(text, /last 7 days/);
  assert.match(text, /Ladder v1/);
  assert.match(text, /cph mark att_tab --reason <done\|escalated\|abandoned>/);

  const table = text.indexOf('\nTier ');
  assert.ok(text.indexOf('Needs you') < table, `Needs you should come before the table:\n${text}`);
  const order = ['flash-high', 'haiku-high', 'sonnet-high', 'opus-medium', 'opus-high', '---', 'claude-sonnet-5-5 low'];
  const positions = order.map((needle) => text.indexOf(needle, table));
  assert.ok(positions.every((position) => position >= 0), `missing a section in:\n${text}`);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, `out of order:\n${text}`);
});

test('cph report with an empty log says nothing needs you', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const result = await env.runCli(['report']);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /Needs you: nothing/);
  assert.doesNotMatch(result.output, /---/);
});

test('cph report collects first, then shows Grade v1 per Tier', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const worktree = (name: string): string => `${env.worktree}-${name}`;

  start(env, 'att_clean', 1, ago(2), { worktree: worktree('clean') });
  end(env, 'att_clean', ago(1.9));
  start(env, 'att_assisted', 2, ago(2), { worktree: worktree('assisted') });
  end(env, 'att_assisted', ago(1.9));
  start(env, 'att_failed', 3, ago(2), { worktree: worktree('failed') });
  end(env, 'att_failed', ago(1.9), { reason: 'abandoned' });
  start(env, 'att_open', 4, ago(1), { worktree: worktree('open') });

  // Grades come only from collected transcripts: one Follow-up turn here, three below.
  new SessionFixture(env.claudeConfig, worktree('clean'))
    .human(ago(1.99), 'build it')
    .human(ago(1.98), 'also the footer')
    .write();
  new SessionFixture(env.claudeConfig, worktree('assisted'))
    .human(ago(1.99), 'build it')
    .human(ago(1.98), 'no, the other button')
    .human(ago(1.97), 'add a test')
    .human(ago(1.96), 'fix the lint error')
    .write();

  const report = JSON.parse((await env.runCli(['report', '--json'])).output) as ReportModel;
  const sonnet = report.tiers.find((tier) => tier.name === 'sonnet-high');
  assert.deepEqual([sonnet?.clean, sonnet?.assisted, sonnet?.failed], [1, 1, 1]);

  const text = (await env.runCli(['report'])).output;
  assert.match(text, /clean +assisted +failed/);
  assert.match(text, /sonnet-high +4 +0 +1 +1 +1\b/);
});
