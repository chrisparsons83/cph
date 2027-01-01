import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ReportModel as FullReport } from '../src/report.js';
import { SessionFixture } from './helpers/claude-transcript.js';
import { appendHalfPointPerDollarSamples, createTestEnv, type TestEnv } from './helpers/harness.js';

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
  append(env, 'attempt.ended', ts, { attempt, via: 'menu', reason: 'done', blame: null, ...patch });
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
  model: string | null;
  deepseekUSD: number;
  notionalCostUSD: number;
  unpricedTokens: number;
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
  sevenDayPct: number | null;
  sevenDayMeasured: number;
}

interface ReportModel {
  window: { days: number; from: string; to: string };
  ladderVersion: number;
  needsYou: Array<{ reason: string; attempt: string; ticket: string; closedTab: boolean; command: string }>;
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
  assert.equal(report.ladderVersion, 2);
  const unmarked = report.needsYou.filter((item) => item.reason === 'unmarked');
  assert.deepEqual(unmarked.map((item) => [item.attempt, item.ticket, item.command]), [
    ['att_tab', 'acme/widgets#4', 'cph mark att_tab --reason <done|escalated|abandoned>'],
  ]);
  // Done Attempts that no Review has been started for come after, whenever they started.
  assert.deepEqual(
    report.needsYou.filter((item) => item.reason === 'review').map((item) => item.attempt),
    ['att_old', 'att_win', 'att_off'],
  );

  const row = (name: string, counts: Partial<TierRow>): TierRow => ({
    name,
    model: null,
    deepseekUSD: 0,
    notionalCostUSD: 0,
    unpricedTokens: 0,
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
    sevenDayPct: null,
    sevenDayMeasured: 0,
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
  assert.deepEqual(report.needsYou.filter((item) => item.reason === 'unmarked'), []);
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
  assert.match(text, /Ladder v2/);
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
  assert.match(text, /sonnet-high +- +4 +0 +1 +1 +1\b/);
});

/** A done Attempt in its own worktree, with the one Review it got (if any), collected from transcripts. */
interface ReviewedSpec {
  attempt: string;
  issue: number;
  route?: typeof SONNET;
  tier?: string;
  /** The Review's Tier and Route; no Review when absent. */
  review?: { tier: string; route: typeof SONNET; override?: boolean };
  /** Lines the Review's transcript says; no transcript when absent. */
  said?: string;
  /** Extra human messages in the Review, each a Follow-up turn. */
  followUps?: number;
}

function reviewed(env: TestEnv, spec: ReviewedSpec): void {
  const worktree = `${env.worktree}-${spec.attempt}`;
  start(env, spec.attempt, spec.issue, ago(3), {
    worktree,
    ...(spec.route === undefined ? {} : { route: spec.route, tier: spec.tier }),
  });
  end(env, spec.attempt, ago(2.9));
  if (spec.review === undefined) return;
  append(env, 'review.started', ago(2), {
    review: `rev_${spec.attempt}`,
    attempt: spec.attempt,
    ticket: { repo: 'acme/widgets', issue: spec.issue, key: `acme/widgets#${spec.issue}` },
    worktree,
    branch: `issue-${spec.issue}`,
    head: 'a'.repeat(40),
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: 'rev', claudeConfigDir: env.claudeConfig },
    route: spec.review.route,
    tier: spec.review.tier,
    ladderVersion: 1,
    tags: spec.review.override === true ? ['override'] : [],
    override: spec.review.override === true,
  });
  append(env, 'review.ended', ago(1.9), { review: `rev_${spec.attempt}`, via: 'exit', exitCode: 0 });
  if (spec.said !== undefined) {
    let session = new SessionFixture(env.claudeConfig, worktree).skill(ago(1.99), 'review', String(spec.issue));
    for (let index = 0; index < (spec.followUps ?? 0) + 1; index += 1) {
      session = session.human(ago(1.98 - index / 1000), `message ${index}`);
    }
    session.said(ago(1.95), spec.said).write();
  }
}

interface ReviewReport extends Omit<ReportModel, 'needsYou'> {
  needsYou: Array<{ attempt: string; reason: string }>;
  reviewResults: Array<{
    name: string;
    reviewed: number;
    withResult: number;
    avgFixed: number | null;
    avgJudgementCalls: number | null;
    avgApplied: number | null;
    defectsKnown: number;
    avgDefects: number | null;
    defectShare: number | null;
  }>;
  reviewGrades: Array<{
    name: string;
    reviews: number;
    clean: number;
    assisted: number;
    failed: number;
    ungraded: number;
    overrides: number;
  }>;
}

function seedReviews(env: TestEnv, withReviews = true): void {
  const only = (spec: ReviewedSpec): ReviewedSpec => (withReviews ? spec : { ...spec, review: undefined });
  const opusHigh = { tier: 'opus-high', route: OPUS };
  reviewed(env, only({ attempt: 'att_a', issue: 1, review: opusHigh, said: 'Judgement calls applied: 1\nReview result: fixed 3, judgement calls 1' }));
  reviewed(env, only({ attempt: 'att_b', issue: 2, review: opusHigh, said: 'Review result: fixed 1, judgement calls 4', followUps: 3 }));
  reviewed(env, only({ attempt: 'att_c', issue: 3, route: OPUS, tier: 'opus-medium', review: { tier: 'flash-high', route: HAIKU, override: true }, said: 'I looked around.' }));
  reviewed(env, only({ attempt: 'att_d', issue: 4, review: opusHigh }));
  reviewed(env, only({ attempt: 'att_e', issue: 5 }));
}

test('cph report groups Review results by the Attempt\'s Tier and Review Grades by the Review\'s Tier', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedReviews(env);

  const report = JSON.parse((await env.runCli(['report', '--json'])).output) as ReviewReport;
  assert.deepEqual(report.reviewResults, [
    { name: 'sonnet-high', reviewed: 3, withResult: 2, avgFixed: 2, avgJudgementCalls: 2.5, avgApplied: 1, defectsKnown: 0, avgDefects: null, defectShare: null },
    { name: 'opus-medium', reviewed: 1, withResult: 0, avgFixed: null, avgJudgementCalls: null, avgApplied: null, defectsKnown: 0, avgDefects: null, defectShare: null },
  ]);
  assert.deepEqual(report.reviewGrades, [
    { name: 'flash-high', reviews: 1, clean: 1, assisted: 0, failed: 0, ungraded: 0, overrides: 1, sevenDayPct: null, sevenDayMeasured: 0, deepseekUSD: 0, notionalCostUSD: 0, unpricedTokens: 0 },
    { name: 'opus-high', reviews: 3, clean: 1, assisted: 1, failed: 0, ungraded: 1, overrides: 0, sevenDayPct: null, sevenDayMeasured: 0, deepseekUSD: 0, notionalCostUSD: 0, unpricedTokens: 0 },
  ]);
});

test('cph report averages Defects, and shares Attempts with one, over only the Reviews with a known count', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const opusHigh = { tier: 'opus-high', route: OPUS };
  const said = (defects: string) => `${defects}Judgement calls applied: 0\nReview result: fixed 3, judgement calls 0`;
  reviewed(env, { attempt: 'att_a', issue: 1, review: opusHigh, said: said('Defects fixed: 3\n') });
  reviewed(env, { attempt: 'att_b', issue: 2, review: opusHigh, said: said('Defects fixed: 0\n') });
  reviewed(env, { attempt: 'att_c', issue: 3, review: opusHigh, said: said('') });
  reviewed(env, { attempt: 'att_d', issue: 4, route: OPUS, tier: 'opus-medium', review: opusHigh, said: said('') });

  const report = JSON.parse((await env.runCli(['report', '--json'])).output) as ReviewReport;
  assert.deepEqual(
    report.reviewResults.map((row) => [row.name, row.withResult, row.defectsKnown, row.avgDefects, row.defectShare]),
    [
      ['sonnet-high', 3, 2, 1.5, 0.5],
      ['opus-medium', 1, 0, null, null],
    ],
  );

  const text = (await env.runCli(['report'])).output;
  assert.match(text, /Tier +Reviewed +w\/ result +avg fixed +avg judgement +avg applied +avg Defects +with a Defect\n/);
  assert.match(text, /^sonnet-high +3 +3 +3\.0 +0\.0 +0\.0 +1\.5 +50% of 2$/m);
  assert.match(text, /^opus-medium +1 +1 +3\.0 +0\.0 +0\.0 +– +–$/m);
});

test('cph report gives Review Grades the same cost columns as the Attempt Tier table', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', 1, ago(3));
  end(env, 'att_1', ago(2.9));
  // Settled by its merged PR, so the sweep leaves the Review snapshot below alone.
  spent(env, 'att_1', ago(2.8), { model: 'claude-sonnet-5-5', notional: 1 });

  append(env, 'review.started', ago(2), { review: 'rev_1', attempt: 'att_1', route: OPUS, tier: 'opus-high', override: false });
  append(env, 'review.observed', ago(1.9), {
    review: 'rev_1',
    tokens: [{ hour: '2026-11-20T08:00:00Z', model: 'deepseek-flash', inputMiss: 0, inputHit: 0, cacheWrite: 0, output: M }],
    notionalCostUSD: 0.4,
    quota: { fiveHour: null, sevenDay: { startPct: 30, endPct: 32, resetsAt: ago(-3), rolledOver: false }, overlappingSessions: [], rateLimitHits: [] },
  });
  append(env, 'review.ended', ago(1.8), { review: 'rev_1', via: 'exit', exitCode: 0 });

  const report = JSON.parse((await env.runCli(['report', '--json'])).output) as {
    reviewGrades: Array<{ name: string; reviews: number; sevenDayPct: number | null; deepseekUSD: number; notionalCostUSD: number }>;
  };
  const row = report.reviewGrades.find((entry) => entry.name === 'opus-high')!;
  assert.deepEqual([row.reviews, row.sevenDayPct, row.deepseekUSD, row.notionalCostUSD], [1, 2, 1.2, 0.4]);

  const text = (await env.runCli(['report'])).output;
  assert.match(text, /Review Grades by the Review's Tier\nTier +Reviews +clean +assisted +failed +ungraded +Override +~7d quota +DeepSeek \$ +~notional \$\nopus-high +1 +1 +0 +0 +0 +0 +2\.0% +\$1\.20 +~\$0\.40/m);
});

test('cph report lists done Attempts with no Review in Needs you, after the unmarked ones', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedReviews(env);
  start(env, 'att_tab', 9, ago(1));
  end(env, 'att_tab', ago(1), { via: 'sighup', reason: null });
  // An Attempt that ended in failure can't be reviewed, so it isn't asked for.
  start(env, 'att_failed', 11, ago(1), { worktree: `${env.worktree}-failed` });
  end(env, 'att_failed', ago(1), { reason: 'abandoned' });

  const report = JSON.parse((await env.runCli(['report', '--json'])).output) as ReviewReport;
  assert.deepEqual(report.needsYou.map((item) => [item.attempt, item.reason]), [
    ['att_tab', 'unmarked'],
    ['att_e', 'review'],
  ]);

  const text = (await env.runCli(['report'])).output;
  assert.match(text, /att_e .*no Review/);
  assert.doesNotMatch(text, /att_a .*no Review/);
});

test('cph report prints the Review sections after the Tier table, and nothing for them without Reviews', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedReviews(env);

  const text = (await env.runCli(['report'])).output;
  const tierTable = text.indexOf('\nTier ');
  const results = text.indexOf('Review results by the Attempt\'s Tier');
  const grades = text.indexOf('Review Grades by the Review\'s Tier');
  assert.ok(tierTable > 0 && results > tierTable && grades > results, `sections out of order:\n${text}`);
  assert.match(text, /sonnet-high +3 +2 +2\.0 +2\.5 +1\.0\b/);
  assert.match(text, /opus-medium +1 +0 +- +- +-/);
  assert.match(text, /opus-high +3 +1 +1 +0 +1 +0\b/);

  const bare = createTestEnv();
  t.after(() => bare.cleanup());
  seed(bare);
  const plain = (await bare.runCli(['report'])).output;
  assert.doesNotMatch(plain, /Review results|Review Grades/);
});

test('cph report leaves the Tier table as it was when Reviews exist', async (t) => {
  const withReviews = createTestEnv();
  const without = createTestEnv();
  t.after(() => {
    withReviews.cleanup();
    without.cleanup();
  });
  seedReviews(withReviews);
  // The same Attempts, with no Review events at all.
  seedReviews(without, false);
  const a = JSON.parse((await withReviews.runCli(['report', '--json'])).output) as ReviewReport;
  const b = JSON.parse((await without.runCli(['report', '--json'])).output) as ReviewReport;
  assert.deepEqual(a.tiers, b.tiers);
  assert.deepEqual(a.offLadder, b.offLadder);
});

test('cph report sums the 7d quota each Tier used, over the Attempts that were measured', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const sampleAt = (iso: string, offsetMs: number, usedPct: number): void =>
    env.appendQuotaSample({
      at: new Date(Date.parse(iso) + offsetMs).toISOString(),
      fiveHour: [5, ago(-1)],
      sevenDay: [usedPct, ago(-4)],
    });

  // Two sonnet Attempts measured at 4 and 2.5 points, one never sampled, and an opus one whose window rolled over.
  start(env, 'att_a', 1, ago(3));
  sampleAt(ago(3), -60_000, 10);
  sampleAt(ago(3), 30_000, 14);
  start(env, 'att_b', 2, ago(2));
  sampleAt(ago(2), 30_000, 16.5);
  start(env, 'att_c', 3, ago(1.5));
  start(env, 'att_d', 4, ago(1), { route: OPUS, tier: 'opus-medium' });
  env.appendQuotaSample({ at: new Date(Date.parse(ago(1)) - 60_000).toISOString(), sevenDay: [97, ago(-0.01)] });
  env.appendQuotaSample({ at: new Date(Date.parse(ago(1)) + 30_000).toISOString(), sevenDay: [2, ago(-7)] });

  const report = JSON.parse((await env.runCli(['report', '--json'])).output) as ReportModel;
  const rows = Object.fromEntries(report.tiers.map((row) => [row.name, row]));

  // att_c starts after att_b's last sample (16.5) and has none of its own, so its window holds no change: 0 points, still measured.
  assert.equal(rows['sonnet-high']?.sevenDayPct, 6.5);
  assert.equal(rows['sonnet-high']?.sevenDayMeasured, 3);
  assert.equal(rows['opus-medium']?.sevenDayPct, null, 'a rolled-over window cannot be subtracted');
  assert.equal(rows['opus-medium']?.sevenDayMeasured, 0);
  assert.equal(rows['flash-high']?.sevenDayPct, null);

  const text = (await env.runCli(['report'])).output;
  assert.match(text, /~7d quota/);
  assert.match(text, /sonnet-high .* 6\.5% +\$0\.00 +~\$0\.00$/m);
  assert.match(text, /flash-high .* - +\$0\.00 +~\$0\.00$/m);
});

function verdict(env: TestEnv, attempt: string, ts: string, patch: Record<string, unknown> = {}): void {
  append(env, 'grader.verdict', ts, {
    attempt,
    run: 'run_1',
    grade: 'failed',
    blame: 'none',
    reason: 'it gave up',
    confidence: 'high',
    promptVersion: 1,
    transcriptSha256: 'f'.repeat(64),
    ...patch,
  });
}

interface GraderReport {
  needsYou: unknown[];
  disagreements: Array<{ attempt: string; ticket: string; grade: string; graderGrade: string; graderReason: string }>;
  retroCandidates: Array<{ attempt: string; inferred: boolean; graderReason: string | null; transcripts: string[] }>;
  ungraded: number;
  grader: {
    compared: number;
    agreed: number;
    agreementRate: number | null;
    runs: number;
    notionalCostUSD: number;
    sevenDayPct: number | null;
  };
  tiers: TierRow[];
}

/** A collected snapshot listing one transcript, so `cph grade` could grade the Attempt. */
function withTranscript(env: TestEnv, attempt: string, ts: string): void {
  append(env, 'attempt.observed', ts, { attempt, transcripts: [{ path: `/transcripts/${attempt}.jsonl`, sha256: 'a'.repeat(64), subagent: false }] });
}

/** Escalated and abandoned Attempts, graded or not, with verdicts that agree and disagree. */
function seedGraded(env: TestEnv): void {
  start(env, 'att_agree', 1, ago(3));
  end(env, 'att_agree', ago(3), { reason: 'escalated' });
  verdict(env, 'att_agree', ago(1));

  start(env, 'att_disagree', 2, ago(3));
  end(env, 'att_disagree', ago(3), { reason: 'abandoned' });
  verdict(env, 'att_disagree', ago(1), { grade: 'assisted', blame: 'environment', reason: 'the test runner hung' });

  start(env, 'att_mine', 3, ago(2));
  end(env, 'att_mine', ago(2), { reason: 'abandoned', blame: 'environment' });
  verdict(env, 'att_mine', ago(1), { blame: 'route' });

  start(env, 'att_ungraded', 4, ago(2));
  end(env, 'att_ungraded', ago(2), { reason: 'escalated' });
  withTranscript(env, 'att_ungraded', ago(2));
  start(env, 'att_old_prompt', 5, ago(2));
  end(env, 'att_old_prompt', ago(2), { reason: 'escalated' });
  withTranscript(env, 'att_old_prompt', ago(2));
  verdict(env, 'att_old_prompt', ago(1), { promptVersion: 0 });

  append(env, 'grader.run', ago(1), {
    run: 'run_1',
    route: { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'medium' },
    promptVersion: 1,
    attempts: ['att_agree', 'att_disagree', 'att_mine'],
    tokens: [],
    notionalCostUSD: 0.25,
    quota: { fiveHour: null, sevenDay: { startPct: 40, endPct: 41.5, resetsAt: ago(-3), rolledOver: false }, overlappingSessions: [], rateLimitHits: [] },
  });
  append(env, 'grader.run', ago(20), {
    run: 'run_old',
    route: { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'medium' },
    promptVersion: 1,
    attempts: [],
    tokens: [],
    notionalCostUSD: 9,
    quota: { fiveHour: null, sevenDay: null, overlappingSessions: [], rateLimitHits: [] },
  });
}

test('cph report --json lists grader disagreements, retro candidates and the ungraded count', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedGraded(env);
  // Gradable but with no transcript: `cph grade` can't grade it, so it isn't counted.
  start(env, 'att_no_transcript', 6, ago(2));
  end(env, 'att_no_transcript', ago(2), { reason: 'escalated' });

  const report = JSON.parse((await env.runCli(['report', '--json'])).output) as GraderReport;
  assert.deepEqual(
    report.disagreements.map(({ attempt, grade, graderGrade, graderReason }) => ({ attempt, grade, graderGrade, graderReason })),
    [{ attempt: 'att_disagree', grade: 'failed', graderGrade: 'assisted', graderReason: 'the test runner hung' }],
  );
  // My environment Blame wins over the grader's route; the grader's fills in only where I gave none.
  assert.deepEqual(
    report.retroCandidates.map(({ attempt, inferred, graderReason }) => ({ attempt, inferred, graderReason })),
    [
      { attempt: 'att_disagree', inferred: true, graderReason: 'the test runner hung' },
      { attempt: 'att_mine', inferred: false, graderReason: 'it gave up' },
    ],
  );
  // One with no verdict, one graded only by an older prompt.
  assert.equal(report.ungraded, 2);
});

test('cph report --json gives a Grader line with the agreement rate and spend inside the window', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedGraded(env);

  const report = JSON.parse((await env.runCli(['report', '--json'])).output) as GraderReport;
  // att_old_prompt's verdict is from an older prompt, so it is stale and not compared.
  assert.deepEqual(report.grader, {
    compared: 3,
    agreed: 2,
    agreementRate: 2 / 3,
    runs: 1,
    notionalCostUSD: 0.25,
    sevenDayPct: 1.5,
  });
});

test('cph report prints the grader parts of Needs you and a Grader line after the Tier table', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedGraded(env);

  const text = (await env.runCli(['report'])).output;
  assert.match(text, /att_disagree .*Grade v1 failed, grader assisted: the test runner hung\n +Grade v1 failed: abandoned\n/);
  assert.match(text, /retro candidates/);
  assert.match(text, /att_disagree .*inferred.*the test runner hung/);
  assert.match(text, /2 Attempts ungraded; run `cph grade`/);
  const table = text.indexOf('\nTier ');
  const graderLine = text.search(/^Grader: agreed on 2 of 3 \(67%\)/m);
  assert.ok(table > 0 && graderLine > table, `Grader line should follow the Tier table:\n${text}`);
  assert.match(text, /Grader: .*1 run .*~7d quota 1\.5% .*~\$0\.25 notional/);
});

test('cph report keeps grader spend out of the Tier rows', async (t) => {
  const graded = createTestEnv();
  const bare = createTestEnv();
  t.after(() => {
    graded.cleanup();
    bare.cleanup();
  });
  seedGraded(graded);
  for (const [attempt, issue, reason] of [['att_agree', 1, 'escalated'], ['att_disagree', 2, 'abandoned'], ['att_mine', 3, 'abandoned'], ['att_ungraded', 4, 'escalated'], ['att_old_prompt', 5, 'escalated']] as const) {
    start(bare, attempt, issue, ago(attempt === 'att_agree' || attempt === 'att_disagree' ? 3 : 2));
    end(bare, attempt, ago(2), { reason, ...(attempt === 'att_mine' ? { blame: 'environment' } : {}) });
  }
  const a = JSON.parse((await graded.runCli(['report', '--json'])).output) as GraderReport;
  const b = JSON.parse((await bare.runCli(['report', '--json'])).output) as GraderReport;
  assert.deepEqual(a.tiers, b.tiers);
  assert.deepEqual(b.grader, { compared: 0, agreed: 0, agreementRate: null, runs: 0, notionalCostUSD: 0, sevenDayPct: null });
});

const M = 1_000_000;

/**
 * A snapshot whose tokens and notional cost are what the Attempt spent, as the collector records
 * them. Give it to a Settled Attempt (ended, escalated or abandoned, or done with a merged PR),
 * or the sweep behind `cph report` collects a newer one over it.
 */
function spent(env: TestEnv, attempt: string, ts: string, spend: { model: string; hour?: string; output?: number; notional?: number; quota?: [number, number] }): void {
  append(env, 'attempt.observed', ts, {
    attempt,
    tokens: [{ hour: spend.hour ?? '2026-11-20T08:00:00Z', model: spend.model, inputMiss: 0, inputHit: 0, cacheWrite: 0, output: spend.output ?? 0 }],
    notionalCostUSD: spend.notional ?? 0,
    pr: { state: 'merged' },
    quota: spend.quota
      ? { fiveHour: null, sevenDay: { startPct: spend.quota[0], endPct: spend.quota[1], resetsAt: ago(-3), rolledOver: false }, overlappingSessions: [], rateLimitHits: [] }
      : null,
  });
}

interface CostReport {
  priceTable: { version: number; checkedOn: string };
  tiers: TierRow[];
  maps: Array<{ map: string; title: string | null; sessions: number; cost: { sevenDayPct: number | null; deepseekUSD: number; notionalCostUSD: number } }>;
  tickets: Array<{
    ticket: string;
    attempts: number;
    cost: { sevenDayPct: number | null; deepseekUSD: number; notionalCostUSD: number };
    parts: {
      planning: { sevenDayPct: number | null; deepseekUSD: number; notionalCostUSD: number };
      attempts: { sevenDayPct: number | null; deepseekUSD: number; notionalCostUSD: number };
      reviews: { sevenDayPct: number | null; deepseekUSD: number; notionalCostUSD: number };
    };
    winning: { attempt: string; rowName: string; cost: { sevenDayPct: number | null; deepseekUSD: number; notionalCostUSD: number } } | null;
  }>;
}

test('cph report splits a Tier into one row per resolved model ID, each with its own cost parts', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const FLASH = { harness: 'dsh-tui', harnessVersion: '0.20.1', model: 'deepseek-flash', effort: 'high' };

  start(env, 'att_a', 1, ago(3));
  end(env, 'att_a', ago(2.9));
  spent(env, 'att_a', ago(2.9), { model: 'claude-sonnet-5-5-20260301', notional: 1.5, quota: [10, 12] });
  start(env, 'att_b', 2, ago(2));
  end(env, 'att_b', ago(1.9));
  spent(env, 'att_b', ago(1.9), { model: 'claude-sonnet-5-5-20260401', notional: 2.25, quota: [12, 13] });
  start(env, 'att_c', 3, ago(1.5));
  end(env, 'att_c', ago(1.4));
  spent(env, 'att_c', ago(1.4), { model: 'claude-sonnet-5-5-20260401', notional: 0.5 });
  start(env, 'att_d', 4, ago(1), { route: FLASH, tier: 'flash-high' });
  end(env, 'att_d', ago(0.9));
  spent(env, 'att_d', ago(0.9), { model: 'deepseek-flash', output: M });

  const report = JSON.parse((await env.runCli(['report', '--json'])).output) as CostReport;
  const sonnet = report.tiers.filter((row) => row.name === 'sonnet-high');

  assert.deepEqual(
    sonnet.map((row) => [row.model, row.attempts, row.notionalCostUSD, row.sevenDayPct, row.deepseekUSD]),
    [
      ['claude-sonnet-5-5-20260301', 1, 1.5, 2, 0],
      ['claude-sonnet-5-5-20260401', 2, 2.75, 1, 0],
    ],
  );
  const flash = report.tiers.filter((row) => row.name === 'flash-high');
  assert.deepEqual(flash.map((row) => [row.model, row.deepseekUSD, row.notionalCostUSD]), [['deepseek-flash', 1.2, 0]]);
  // A Tier nobody ran on keeps one empty row so the Ladder still reads in full.
  assert.deepEqual(report.tiers.filter((row) => row.name === 'opus-high').map((row) => [row.model, row.attempts]), [[null, 0]]);
});

test('cph report prints DeepSeek $ and ~notional $ as separate Tier columns and never adds them', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const FLASH = { harness: 'dsh-tui', harnessVersion: '0.20.1', model: 'deepseek-flash', effort: 'high' };

  start(env, 'att_a', 1, ago(2));
  end(env, 'att_a', ago(1.9));
  spent(env, 'att_a', ago(1.9), { model: 'claude-sonnet-5-5', notional: 3.25, quota: [10, 14.5] });
  start(env, 'att_d', 4, ago(1), { route: FLASH, tier: 'flash-high' });
  end(env, 'att_d', ago(0.9));
  spent(env, 'att_d', ago(0.9), { model: 'deepseek-flash', output: M });

  const text = (await env.runCli(['report'])).output;

  assert.match(text, /Tier +Model +Attempts .* ~7d quota +DeepSeek \$ +~notional \$$/m);
  assert.match(text, /^flash-high +deepseek-flash .* -  +\$1\.20 +~\$0\.00$/m);
  assert.match(text, /^sonnet-high +claude-sonnet-5-5 .* 4\.5%  +\$0\.00 +~\$3\.25$/m);
});

test('cph report gives each Ticket the cost of all its parts, with the winning Attempt beside it', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const FLASH = { harness: 'dsh-tui', harnessVersion: '0.20.1', model: 'deepseek-flash', effort: 'high' };

  start(env, 'att_flash', 7, ago(3), { route: FLASH, tier: 'flash-high' });
  end(env, 'att_flash', ago(2.9), { reason: 'escalated' });
  spent(env, 'att_flash', ago(2.9), { model: 'deepseek-flash', output: M });
  start(env, 'att_sonnet', 7, ago(2.8), { prevAttempt: 'att_flash' });
  end(env, 'att_sonnet', ago(2.5));
  spent(env, 'att_sonnet', ago(2.5), { model: 'claude-sonnet-5-5', notional: 2, quota: [20, 23] });
  // The Review of the winning Attempt: its cost joins the Ticket, never the Attempt's.
  append(env, 'review.started', ago(2.4), { review: 'rev_sonnet', attempt: 'att_sonnet', route: OPUS, tier: 'opus-high', override: false });
  append(env, 'review.observed', ago(2.3), { review: 'rev_sonnet', tokens: [], notionalCostUSD: 0.75 });
  append(env, 'review.ended', ago(2.2), { review: 'rev_sonnet', via: 'exit', exitCode: 0 });
  // Planning about the Ticket, keyed to it even though it started long before the window.
  append(env, 'session.started', ago(30), {
    session: 'ses_7',
    kind: 'triage',
    project: { repo: 'acme/widgets' },
    issue: 7,
    worktree: '/w/main',
    route: OPUS,
  });
  append(env, 'session.ended', ago(30), { session: 'ses_7', via: 'exit', exitCode: 0 });
  // Observed after it ended, so it is Settled and the report doesn't collect it again.
  append(env, 'session.observed', ago(29.9), { session: 'ses_7', tokens: [], notionalCostUSD: 0.5 });
  start(env, 'att_other', 8, ago(1));
  end(env, 'att_other', ago(0.9), { reason: 'abandoned' });
  spent(env, 'att_other', ago(0.9), { model: 'claude-sonnet-5-5', notional: 9 });
  start(env, 'att_ancient', 9, ago(30));
  end(env, 'att_ancient', ago(29.9), { reason: 'abandoned' });
  spent(env, 'att_ancient', ago(29.9), { model: 'claude-sonnet-5-5', notional: 99 });

  const report = JSON.parse((await env.runCli(['report', '--json'])).output) as CostReport;

  assert.equal(report.priceTable.version, 1);
  assert.deepEqual(report.tickets.map((ticket) => ticket.ticket), ['acme/widgets#7', 'acme/widgets#8']);
  const [seven, eight] = report.tickets;
  assert.deepEqual(
    [seven?.parts.planning.notionalCostUSD, seven?.parts.attempts.notionalCostUSD, seven?.parts.reviews.notionalCostUSD],
    [0.5, 2, 0.75],
  );
  assert.deepEqual(
    [seven?.attempts, seven?.cost.deepseekUSD, seven?.cost.notionalCostUSD, seven?.cost.sevenDayPct],
    [2, 1.2, 3.25, 3],
  );
  assert.deepEqual(seven?.winning, {
    attempt: 'att_sonnet',
    rowName: 'sonnet-high',
    cost: { sevenDayPct: 3, sevenDayMeasured: 1, deepseekUSD: 0, notionalCostUSD: 2, unpricedTokens: 0 },
  });
  assert.equal(eight?.winning, null);

  const text = (await env.runCli(['report'])).output;
  assert.match(text, /^Ticket cost/m);
  assert.match(text, /^acme\/widgets#7 +2 .*\$1\.20 +~\$3\.25 .*sonnet-high .*\$0\.00 +~\$2\.00$/m);
  assert.match(text, /^acme\/widgets#8 +1 .*~\$9\.00 +- /m);
  assert.doesNotMatch(text, /acme\/widgets#9/);
});

test('cph report gives each Wayfinder map a Map cost row, kept out of Ticket cost', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setClosedIssues([
    { number: 500, title: 'Big map', url: 'https://github.com/acme/widgets/issues/500', labels: ['wayfinder:map'], parent: null },
    { number: 501, title: 'Chart the route', url: 'https://github.com/acme/widgets/issues/501', labels: ['wayfinder:grilling'], parent: { number: 500 } },
    // Under the map, but with no wayfinder label of its own: a Ticket, so its sessions are Ticket cost.
    { number: 502, title: 'Build the route', url: 'https://github.com/acme/widgets/issues/502', labels: ['ready-for-agent'], parent: { number: 500 } },
    { number: 7, title: 'Ticket 7', url: 'https://github.com/acme/widgets/issues/7', labels: ['ready-for-agent'], parent: null },
  ]);

  start(env, 'att_7', 7, ago(2));
  end(env, 'att_7', ago(1.9));
  spent(env, 'att_7', ago(1.9), { model: 'claude-sonnet-5-5', notional: 1 });
  // An Attempt on the map's ticket: its Grill stays Map cost, never this Ticket's Planning too.
  start(env, 'att_501', 501, ago(1.5));
  end(env, 'att_501', ago(1.4));
  spent(env, 'att_501', ago(1.4), { model: 'claude-sonnet-5-5', notional: 3 });

  const planning = (session: string, kind: string, issue: number, notional: number, quota?: [number, number]): void => {
    append(env, 'session.started', ago(2), {
      session,
      kind,
      project: { repo: 'acme/widgets' },
      issue,
      worktree: '/w/main',
      route: SONNET,
    });
    append(env, 'session.ended', ago(1.9), { session, via: 'exit', exitCode: 0 });
    append(env, 'session.observed', ago(1.8), {
      session,
      tokens: [],
      notionalCostUSD: notional,
      quota: quota
        ? { fiveHour: null, sevenDay: { startPct: quota[0], endPct: quota[1], resetsAt: ago(-3), rolledOver: false }, overlappingSessions: [], rateLimitHits: [] }
        : null,
    });
  };
  // A Grill on the map's ticket and a Triage on the map itself are both Map cost.
  planning('ses_grill', 'grill', 501, 4, [10, 12]);
  planning('ses_map_triage', 'triage', 500, 2);
  // A wayfinder session keyed to the map itself is Map cost too.
  planning('ses_map_wayfinder', 'wayfinder', 500, 1);
  // A wayfinder session keyed to a Ticket is never Ticket cost, and not Map cost either.
  planning('ses_wayfinder', 'wayfinder', 7, 8);
  // A Triage on the Ticket is Ticket Planning cost.
  planning('ses_ticket_triage', 'triage', 7, 0.5);
  // A Grill on a Ticket under the map is that Ticket's cost, never Map cost.
  planning('ses_ticket_grill', 'grill', 502, 0.25);
  start(env, 'att_502', 502, ago(1.2));
  end(env, 'att_502', ago(1.1));

  const report = JSON.parse((await env.runCli(['report', '--json'])).output) as CostReport;

  assert.deepEqual(report.maps.map((row) => [row.map, row.title, row.sessions]), [['acme/widgets#500', 'Big map', 3]]);
  assert.deepEqual(
    [report.maps[0]?.cost.sevenDayPct, report.maps[0]?.cost.notionalCostUSD],
    [2, 7],
    'the map takes its ticket sessions and its own, and never the wayfinder session on a Ticket',
  );
  const seven = report.tickets.find((ticket) => ticket.ticket === 'acme/widgets#7')!;
  assert.equal(seven.parts.planning.notionalCostUSD, 0.5, 'the wayfinder session is not Ticket Planning');
  assert.equal(seven.cost.notionalCostUSD, 1.5);
  const mapTicket = report.tickets.find((ticket) => ticket.ticket === 'acme/widgets#501')!;
  assert.equal(mapTicket.parts.planning.notionalCostUSD, 0, 'Map cost is never part of a Ticket cost');
  assert.equal(mapTicket.cost.notionalCostUSD, 3);
  const underMap = report.tickets.find((ticket) => ticket.ticket === 'acme/widgets#502')!;
  assert.equal(underMap.parts.planning.notionalCostUSD, 0.25, 'a Ticket under a map keeps its own Planning cost');

  const text = (await env.runCli(['report'])).output;
  assert.match(text, /^Map cost/m);
  assert.match(text, /^acme\/widgets#500 +Big map +3 +2\.0% +.+\$0\.00 +~\$7\.00$/m);
});

/** One of everything that shows 7d quota points, spent while that fitted rate holds. */
function seedEstimates(env: TestEnv): void {
  env.setClosedIssues([
    { number: 500, title: 'Big map', url: 'https://github.com/acme/widgets/issues/500', labels: ['wayfinder:map'], parent: null },
    { number: 7, title: 'Ticket 7', url: 'https://github.com/acme/widgets/issues/7', labels: ['ready-for-agent'], parent: null },
  ]);
  appendHalfPointPerDollarSamples(env);
  start(env, 'att_7', 7, ago(3));
  end(env, 'att_7', ago(2.9));
  spent(env, 'att_7', ago(2.9), { model: 'claude-sonnet-5-5', notional: 3, quota: [30, 34] });
  append(env, 'review.started', ago(2.8), { review: 'rev_7', attempt: 'att_7', route: OPUS, tier: 'opus-high', override: false });
  append(env, 'review.observed', ago(2.7), { review: 'rev_7', tokens: [], notionalCostUSD: 1 });
  append(env, 'review.ended', ago(2.6), { review: 'rev_7', via: 'exit', exitCode: 0 });
  for (const [session, issue, notional] of [['ses_7', 7, 0.2], ['ses_map', 500, 5]] as const) {
    append(env, 'session.started', ago(2), { session, kind: 'triage', project: { repo: 'acme/widgets' }, issue, worktree: '/w/main', route: OPUS });
    append(env, 'session.ended', ago(1.9), { session, via: 'exit', exitCode: 0 });
    append(env, 'session.observed', ago(1.8), { session, tokens: [], notionalCostUSD: notional, quota: null });
  }
  append(env, 'grader.run', ago(1), { run: 'run_1', attempts: [], tokens: [], notionalCostUSD: 0.6, quota: null });
  // Spent before any cost was sampled, so only its whole-point figure can be shown.
  start(env, 'att_early', 8, ago(5), { route: OPUS, tier: 'opus-medium' });
  end(env, 'att_early', ago(4.9), { reason: 'abandoned' });
  spent(env, 'att_early', ago(4.9), { model: 'claude-opus-5-5', notional: 9, quota: [10, 14] });
}

test('cph report shows the Quota estimate everywhere it shows 7d quota, else the measured figure', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedEstimates(env);

  const report = JSON.parse((await env.runCli(['report', '--json'])).output) as FullReport;

  const tier = (name: string) => report.tiers.find((row) => row.name === name);
  assert.deepEqual([tier('sonnet-high')?.sevenDayPct, tier('sonnet-high')?.sevenDayMeasured], [1.5, 1]);
  assert.equal(tier('opus-medium')?.sevenDayPct, 4);
  const seven = report.tickets.find((ticket) => ticket.ticket === 'acme/widgets#7')!;
  assert.deepEqual(
    [seven.parts.planning.sevenDayPct, seven.parts.attempts.sevenDayPct, seven.parts.reviews.sevenDayPct, seven.cost.sevenDayPct],
    [0.1, 1.5, 0.5, 2.1],
  );
  assert.equal(seven.winning?.cost.sevenDayPct, 1.5);
  assert.equal(report.maps[0]?.cost.sevenDayPct, 2.5);
  assert.equal(report.reviewGrades[0]?.sevenDayPct, 0.5);
  assert.equal(report.grader.sevenDayPct, 0.3);
  assert.equal(report.planning.sevenDayPct, 2.6);
});

test('cph report labels the figure ~7d quota, prints it to one decimal and stores no estimate', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seedEstimates(env);
  const logged = env.events();

  const text = (await env.runCli(['report'])).output;

  assert.match(text, /Tier +Model +Attempts .* ~7d quota +DeepSeek \$ +~notional \$$/m);
  assert.match(text, /^sonnet-high +claude-sonnet-5-5 .* 1\.5% +\$0\.00 +~\$3\.00$/m);
  assert.match(text, /^Ticket +Attempts +~7d quota .*plan ~7d .*att ~7d .*rev ~7d .*win ~7d quota/m);
  assert.match(text, /^acme\/widgets#7 +1 +2\.1% /m);
  assert.match(text, /Grader: .*~7d quota 0\.3% /);
  assert.match(text, /Planning: .*~7d quota 2\.6% /);
  assert.doesNotMatch(text, /(?<!~)7d quota/);
  assert.deepEqual(env.events(), logged);
});

test('cph report ends by pointing at the Report view in cph ui', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  seed(env);

  const text = (await env.runCli(['report'])).output;
  assert.match(text.trimEnd().split('\n').at(-1) ?? '', /cph ui/);
  assert.doesNotMatch(text, /--html/);
});
