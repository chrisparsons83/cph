import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { appendHalfPointPerDollarSamples, createTestEnv, type TestEnv, type UiServer } from './helpers/harness.js';

const DAY = 24 * 60 * 60 * 1000;
const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };
const OPUS = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-opus-5-5', effort: 'medium' };

let seq = 0;
/** A time `days` before now, so the merged window is measured against the real clock. */
function ago(days: number): string {
  return new Date(Date.now() - days * DAY).toISOString();
}

function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_${seq}`, ts, type, ...body });
}

function started(env: TestEnv, attempt: string, issue: number, ts: string, patch: Record<string, unknown> = {}): void {
  append(env, 'attempt.started', ts, {
    attempt,
    ticket: { repo: 'acme/widgets', issue, key: `acme/widgets#${issue}` },
    phase: 'build',
    kind: 'implement',
    spec: { title: `Recorded title ${issue}`, bodySha256: 'x', issueUpdatedAt: ts },
    worktree: env.worktree,
    branch: `issue-${issue}`,
    route: SONNET,
    tier: 'sonnet-high',
    tags: [],
    ...patch,
  });
}

function ended(env: TestEnv, attempt: string, ts: string, reason: string, blame: string | null = null): void {
  append(env, 'attempt.ended', ts, { attempt, via: 'menu', reason, blame });
}

/** A collected Attempt snapshot whose PR is in `state`. */
function observed(env: TestEnv, attempt: string, ts: string, pr: { state: string; mergedAt?: string | null; number?: number }): void {
  const number = pr.number ?? 50;
  append(env, 'attempt.observed', ts, {
    attempt,
    transcripts: [{ path: `/transcripts/${attempt}.jsonl`, sha256: 'x', subagent: false }],
    followUpTurns: 0,
    commits: { harness: [], hand: [], uncertain: false },
    pr: { number, url: `https://github.com/acme/widgets/pull/${number}`, state: pr.state, mergedAt: pr.mergedAt ?? null, mergeSha: null },
  });
}

function reviewStarted(env: TestEnv, review: string, attempt: string, issue: number, ts: string): void {
  append(env, 'review.started', ts, {
    review,
    attempt,
    ticket: { repo: 'acme/widgets', issue, key: `acme/widgets#${issue}` },
    worktree: env.worktree,
    route: OPUS,
    tier: 'opus-medium',
  });
}

function reviewEnded(env: TestEnv, review: string, ts: string): void {
  append(env, 'review.ended', ts, { review, via: 'exit' });
}

function reviewObserved(
  env: TestEnv,
  review: string,
  ts: string,
  result: { fixed: number; judgementCalls: number; applied: number | null; defects?: number },
  patch: Record<string, unknown> = {},
): void {
  append(env, 'review.observed', ts, {
    review,
    transcripts: [{ path: `/transcripts/${review}.jsonl`, sha256: 'x', subagent: false }],
    followUpTurns: 0,
    commits: { harness: [], hand: [], uncertain: false },
    pr: { number: 70, url: 'https://github.com/acme/widgets/pull/70', state: 'open', mergedAt: null, mergeSha: null },
    reviewResult: result,
    ...patch,
  });
}

function ghIssue(number: number, labels: string[], patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: `Issue ${number}`,
    url: `https://github.com/acme/widgets/issues/${number}`,
    labels: labels.map((name) => ({ name })),
    blockedBy: { nodes: [], totalCount: 0 },
    parent: null,
    ...patch,
  };
}

interface AttemptBody {
  id: string;
  kind: string | null;
  tier: string | null;
  route: Record<string, string>;
  grade: string | null;
  endReason: string | null;
  blame: string | null;
  startedAt: string;
  endedAt: string | null;
  inFlight: boolean;
  elapsedMs: number;
  pr: { state: string | null; number: number | null; url: string | null; mergedAt: string | null } | null;
  cost: { sevenDayPct: number | null; deepseekUSD: number; notionalCostUSD: number };
  review: { available: boolean; reason: string | null };
  reviewRun: {
    id: string;
    tier: string | null;
    route: Record<string, string>;
    open: boolean;
    startedAt: string;
    endedAt: string | null;
    elapsedMs: number;
    grade: string | null;
    cost: { sevenDayPct: number | null; deepseekUSD: number; notionalCostUSD: number };
    result: { fixed: number; judgementCalls: number; applied: number | null; defects: number | null } | null;
  } | null;
}

interface TicketBody {
  repo: string;
  issue: number;
  title: string;
  url: string;
  labels: string[];
  stage: string | null;
  onBoard: boolean;
  map: number | null;
  score: { size: string | null; verifiable: boolean | null; unscored: boolean };
  startingTier: { name: string; route: Record<string, string> };
  blockers: { allClosed: boolean; open: Array<{ number: number; title: string }> };
  path: Array<{ attempt: string; rowName: string; grade: string | null; endReason: string | null; open: boolean; needsMark: boolean }>;
  review: { attempt: string; open: boolean; tier: string | null; available: boolean; reason: string | null } | null;
  cost: {
    total: { sevenDayPct: number | null; deepseekUSD: number; notionalCostUSD: number };
    planning: { sevenDayPct: number | null; deepseekUSD: number; notionalCostUSD: number };
    attempts: { sevenDayPct: number | null; deepseekUSD: number; notionalCostUSD: number };
    reviews: { sevenDayPct: number | null; deepseekUSD: number; notionalCostUSD: number };
  };
  planning: Array<{
    id: string;
    kind: string | null;
    startedAt: string;
    endedAt: string | null;
    cost: { sevenDayPct: number | null; deepseekUSD: number; notionalCostUSD: number };
  }>;
  pr: { state: string | null; number: number | null; url: string | null; mergedAt: string | null } | null;
  needsYou: { unmarked: boolean; graderDisagreement: boolean; retroCandidate: boolean };
  session: string | null;
  lastOutcome: string | null;
  enteredAt: string | null;
  elapsedMs: number | null;
  attempts: AttemptBody[];
}

async function readTicket(ui: UiServer, issue: number, repo = 'acme/widgets'): Promise<TicketBody> {
  const response = await ui.getJson(`api/ticket?repo=${repo}&issue=${String(issue)}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as TicketBody;
}

function setup(t: TestContext): TestEnv {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  return env;
}

test('the detail endpoint gives one Ticket its whole Attempt and Review history, whatever stage holds it', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(7, ['ready-for-agent', 'size:s', 'verifiable:yes', 'bug'])]);
  // The first Attempt failed on the Route, then a second one finished and was reviewed.
  started(env, 'att_7a', 7, ago(3));
  ended(env, 'att_7a', ago(2.9), 'escalated', 'route');
  started(env, 'att_7b', 7, ago(2));
  ended(env, 'att_7b', ago(1.9), 'done');
  observed(env, 'att_7b', ago(1.8), { state: 'open', number: 70 });
  reviewStarted(env, 'rev_7', 'att_7b', 7, ago(1.7));
  reviewObserved(env, 'rev_7', ago(1.65), { fixed: 2, judgementCalls: 1, applied: 1 });
  reviewEnded(env, 'rev_7', ago(1.6));

  const ticket = await readTicket(await env.startUi(), 7);

  assert.equal(ticket.stage, 'pr-open');
  assert.equal(ticket.onBoard, true);
  assert.equal(ticket.title, 'Issue 7');
  assert.equal(ticket.url, 'https://github.com/acme/widgets/issues/7');
  assert.deepEqual(ticket.labels, ['ready-for-agent', 'size:s', 'verifiable:yes', 'bug']);
  assert.deepEqual(ticket.score, { size: 'S', verifiable: true, unscored: false });
  assert.deepEqual(ticket.startingTier.name, 'flash-high');
  assert.deepEqual(ticket.blockers, { allClosed: true, open: [] });
  assert.deepEqual(ticket.pr, {
    state: 'open',
    number: 70,
    url: 'https://github.com/acme/widgets/pull/70',
    mergedAt: null,
  });
  assert.deepEqual(ticket.needsYou, { unmarked: false, graderDisagreement: false, retroCandidate: false });
  assert.deepEqual(
    ticket.path.map((step) => [step.attempt, step.rowName, step.grade, step.endReason]),
    [
      ['att_7a', 'sonnet-high', 'failed', 'escalated'],
      ['att_7b', 'sonnet-high', 'clean', 'done'],
    ],
  );

  assert.equal(ticket.attempts.length, 2);
  const [first, second] = ticket.attempts as [AttemptBody, AttemptBody];
  assert.equal(first.id, 'att_7a');
  assert.equal(first.grade, 'failed');
  assert.equal(first.endReason, 'escalated');
  assert.equal(first.blame, 'route');
  assert.equal(first.inFlight, false);
  assert.equal(first.tier, 'sonnet-high');
  assert.deepEqual(first.route, { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' });
  assert.equal(first.review.available, false);
  assert.equal(first.review.reason, 'the Attempt was escalated');
  assert.equal(first.reviewRun, null);
  assert.ok(first.elapsedMs >= 0.09 * DAY && first.elapsedMs < 0.11 * DAY, `first ran ${first.elapsedMs}ms`);

  assert.equal(second.id, 'att_7b');
  assert.equal(second.grade, 'clean');
  assert.equal(second.endReason, 'done');
  assert.equal(second.review.available, false);
  assert.equal(second.review.reason, 'the Attempt already has a Review');
  assert.ok(second.elapsedMs >= 0.09 * DAY && second.elapsedMs < 0.11 * DAY, `second ran ${second.elapsedMs}ms`);
  assert.deepEqual(second.pr, {
    state: 'open',
    number: 70,
    url: 'https://github.com/acme/widgets/pull/70',
    mergedAt: null,
  });
  assert.equal(second.reviewRun?.id, 'rev_7');
  assert.equal(second.reviewRun?.tier, 'opus-medium');
  assert.deepEqual(second.reviewRun?.route, { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' });
  assert.equal(second.reviewRun?.open, false);
  assert.equal(second.reviewRun?.grade, 'clean');
  assert.deepEqual(second.reviewRun?.result, { fixed: 2, judgementCalls: 1, applied: 1, defects: null });
  assert.ok((second.reviewRun?.elapsedMs ?? 0) >= 0.09 * DAY, `the Review ran ${String(second.reviewRun?.elapsedMs)}ms`);
  assert.equal(ticket.review?.attempt, 'att_7b');
  assert.equal(ticket.review?.available, false);
});

test("a Ticket read never asks GitHub for a container's sub-issue order", async (t) => {
  const env = setup(t);
  // #7's map is open, so a board read would ask for its sub-issue order; a Ticket read has no grouping to do.
  env.setIssues([
    ghIssue(5, ['wayfinder:map'], { subIssues: [7] }),
    ghIssue(7, ['wayfinder:grilling'], { parent: { number: 5 } }),
  ]);

  const ticket = await readTicket(await env.startUi(), 7);

  assert.equal(ticket.title, 'Issue 7');
  assert.deepEqual(
    env.logs('gh').filter((call) => call.argv.some((arg) => String(arg).includes('subIssues('))),
    [],
  );
});

test('an Attempt logged as diagnose still shows on the Ticket detail as one', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(8, ['ready-for-agent'])]);
  append(env, 'attempt.started', ago(2), {
    attempt: 'att_d',
    ticket: { repo: 'acme/widgets', issue: 8, key: 'acme/widgets#8' },
    phase: 'build',
    kind: 'diagnose',
    worktree: '/w/diagnose-8',
    route: OPUS,
    tier: 'opus-medium',
    tags: [],
  });
  ended(env, 'att_d', ago(1.9), 'abandoned');

  const ticket = await readTicket(await env.startUi(), 8);

  assert.deepEqual(
    ticket.attempts.map((attempt) => [attempt.id, attempt.kind, attempt.grade]),
    [['att_d', 'diagnose', 'failed']],
  );
});

test('the detail endpoint gives each Planning session, Attempt and Review its cost, and the Ticket total', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(8, ['ready-for-agent', 'size:s', 'verifiable:yes'])]);

  started(env, 'att_8', 8, ago(3));
  ended(env, 'att_8', ago(2.9), 'done');
  append(env, 'attempt.observed', ago(2.8), {
    attempt: 'att_8',
    transcripts: [{ path: '/transcripts/att_8.jsonl', sha256: 'x', subagent: false }],
    tokens: [],
    notionalCostUSD: 1,
    quota: { fiveHour: null, sevenDay: { startPct: 10, endPct: 12, resetsAt: ago(-3), rolledOver: false }, overlappingSessions: [], rateLimitHits: [] },
    pr: { number: 80, url: 'https://github.com/acme/widgets/pull/80', state: 'open', mergedAt: null, mergeSha: null },
  });
  reviewStarted(env, 'rev_8', 'att_8', 8, ago(2.7));
  reviewObserved(env, 'rev_8', ago(2.6), { fixed: 1, judgementCalls: 0, applied: 1 }, {
    notionalCostUSD: 0.4,
    quota: { fiveHour: null, sevenDay: { startPct: 30, endPct: 31, resetsAt: ago(-3), rolledOver: false }, overlappingSessions: [], rateLimitHits: [] },
  });
  reviewEnded(env, 'rev_8', ago(2.5));
  append(env, 'session.started', ago(4), {
    session: 'ses_8',
    kind: 'triage',
    project: { repo: 'acme/widgets' },
    issue: 8,
    worktree: '/w/main',
    route: OPUS,
  });
  append(env, 'session.ended', ago(3.9), { session: 'ses_8', via: 'exit', exitCode: 0 });
  append(env, 'session.observed', ago(3.8), {
    session: 'ses_8',
    tokens: [],
    notionalCostUSD: 0.5,
    quota: { fiveHour: null, sevenDay: { startPct: 20, endPct: 21, resetsAt: ago(-3), rolledOver: false }, overlappingSessions: [], rateLimitHits: [] },
  });

  const ticket = await readTicket(await env.startUi(), 8);

  assert.deepEqual(
    [ticket.cost.planning.notionalCostUSD, ticket.cost.attempts.notionalCostUSD, ticket.cost.reviews.notionalCostUSD, ticket.cost.total.notionalCostUSD],
    [0.5, 1, 0.4, 1.9],
  );
  assert.equal(ticket.cost.total.sevenDayPct, 4);
  assert.deepEqual(ticket.planning.map((session) => [session.id, session.kind, session.cost.notionalCostUSD]), [['ses_8', 'triage', 0.5]]);
  assert.equal(ticket.attempts[0]?.cost.notionalCostUSD, 1);
  assert.equal(ticket.attempts[0]?.reviewRun?.cost.notionalCostUSD, 0.4);
});

test("the detail endpoint's quota figures are Quota estimates once a 7d rate can be fitted", async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(8, ['ready-for-agent', 'size:s', 'verifiable:yes'])]);
  appendHalfPointPerDollarSamples(env);
  started(env, 'att_8', 8, ago(3));
  ended(env, 'att_8', ago(2.9), 'done');
  append(env, 'attempt.observed', ago(2.8), {
    attempt: 'att_8',
    transcripts: [{ path: '/transcripts/att_8.jsonl', sha256: 'x', subagent: false }],
    tokens: [],
    notionalCostUSD: 3,
    quota: null,
    pr: { number: 80, url: 'https://github.com/acme/widgets/pull/80', state: 'merged', mergedAt: ago(2.8), mergeSha: 'abc' },
  });

  const ticket = await readTicket(await env.startUi(), 8);

  assert.deepEqual([ticket.attempts[0]?.cost.sevenDayPct, ticket.cost.total.sevenDayPct], [1.5, 1.5]);
});

test("a diagnose session's cost is part of the Ticket cost's Planning part, and it is never graded", async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(8, ['ready-for-agent', 'size:s', 'verifiable:yes'])]);
  append(env, 'session.started', ago(2), {
    session: 'ses_d',
    kind: 'diagnose',
    project: { repo: 'acme/widgets' },
    issue: 8,
    worktree: '/w/diagnose-8',
    route: OPUS,
  });
  append(env, 'session.ended', ago(1.9), { session: 'ses_d', via: 'exit', exitCode: 0 });
  append(env, 'session.observed', ago(1.8), { session: 'ses_d', tokens: [], notionalCostUSD: 0.7, quota: null });

  const ticket = await readTicket(await env.startUi(), 8);

  assert.deepEqual(ticket.planning.map((session) => [session.id, session.kind, session.cost.notionalCostUSD]), [['ses_d', 'diagnose', 0.7]]);
  assert.equal(ticket.cost.planning.notionalCostUSD, 0.7);
  assert.deepEqual(ticket.attempts, [], 'a session is never an Attempt, so there is nothing to grade');
});

test('a Ticket merged more than seven days ago is off the board, and still has its whole detail', async (t) => {
  const env = setup(t);
  env.setIssues([]);
  env.setIssue(ghIssue(9, ['ready-for-agent', 'size:m', 'verifiable:yes'], { title: 'Shipped long ago' }));
  const mergedAt = ago(8);
  started(env, 'att_9', 9, ago(20));
  ended(env, 'att_9', ago(19), 'done');
  observed(env, 'att_9', ago(18), { state: 'merged', number: 90, mergedAt });

  const ticket = await readTicket(await env.startUi(), 9);

  assert.equal(ticket.onBoard, false);
  assert.equal(ticket.stage, null);
  assert.equal(ticket.title, 'Shipped long ago');
  assert.equal(ticket.attempts.length, 1);
  assert.equal(ticket.attempts[0]?.grade, 'clean');
  assert.deepEqual(ticket.pr, {
    state: 'merged',
    number: 90,
    url: 'https://github.com/acme/widgets/pull/90',
    mergedAt,
  });
});

test('a Planning Ticket on the board keeps its session in the detail', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(3, ['needs-info'])]);
  append(env, 'session.started', ago(0.5), {
    session: 'ses_3',
    kind: 'triage',
    project: { repo: 'acme/widgets' },
    issue: 3,
    worktree: env.worktree,
    route: SONNET,
  });
  append(env, 'session.observed', ago(0.3), { session: 'ses_3', tokens: [], notionalCostUSD: 0.3 });

  const ticket = await readTicket(await env.startUi(), 3);

  assert.equal(ticket.onBoard, true);
  assert.equal(ticket.stage, 'planning');
  assert.equal(ticket.session, 'triage');
  assert.deepEqual(ticket.attempts, []);
  assert.deepEqual(ticket.path, []);
  assert.deepEqual(ticket.planning.map((session) => [session.id, session.kind, session.cost.notionalCostUSD]), [['ses_3', 'triage', 0.3]]);
  assert.equal(ticket.cost.planning.notionalCostUSD, 0.3);
  assert.equal(ticket.cost.total.notionalCostUSD, 0.3);
});

test('reading one Ticket collects nothing, and a missing or unknown Ticket is refused', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, [])]);
  const ui = await env.startUi();
  const logged = env.events().length;

  await readTicket(ui, 1);
  assert.equal(env.events().length, logged, 'a detail read appends no event');

  for (const path of ['api/ticket', 'api/ticket?repo=acme/widgets', 'api/ticket?repo=--help&issue=1', 'api/ticket?repo=acme/widgets&issue=0']) {
    assert.equal((await ui.getJson(path)).status, 400, path);
  }

  env.setIssues([]);
  env.setIssue({ number: null });
  const unknown = await ui.getJson('api/ticket?repo=acme/widgets&issue=404');
  assert.equal(unknown.status, 404, JSON.stringify(unknown.body));
});

test('a Wayfinder ticket shown under its map is on the board and names the map a Grill needs; the map has no detail', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(5, ['wayfinder:map']), ghIssue(14, ['wayfinder:ticket'], { parent: { number: 5 } })]);
  const ui = await env.startUi();

  const child = await readTicket(ui, 14);
  assert.equal(child.onBoard, true);
  assert.equal(child.map, 5);

  const map = await ui.getJson('api/ticket?repo=acme/widgets&issue=5');
  assert.equal(map.status, 404, 'a map holds Tickets but is not one');
});

test('a Ticket under a map with no wayfinder label names no map, and its Planning sessions are its own cost', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(5, ['wayfinder:map']), ghIssue(20, ['ready-for-agent'], { parent: { number: 5 } })]);
  append(env, 'session.started', ago(2), {
    session: 'ses_20',
    kind: 'grill',
    project: { repo: 'acme/widgets' },
    issue: 20,
    worktree: '/w/main',
    route: OPUS,
  });
  append(env, 'session.ended', ago(1.9), { session: 'ses_20', via: 'exit', exitCode: 0 });
  append(env, 'session.observed', ago(1.8), { session: 'ses_20', tokens: [], notionalCostUSD: 0.6, quota: null });

  const ticket = await readTicket(await env.startUi(), 20);

  assert.equal(ticket.stage, 'ready');
  assert.equal(ticket.onBoard, true);
  assert.equal(ticket.map, null);
  assert.deepEqual(ticket.planning.map((session) => [session.id, session.kind, session.cost.notionalCostUSD]), [['ses_20', 'grill', 0.6]]);
  assert.equal(ticket.cost.planning.notionalCostUSD, 0.6);
});

interface IssueContentBody {
  number: number;
  url: string;
  state: string;
  bodyHTML: string;
  comments: Array<{ author: string | null; createdAt: string; url: string; bodyHTML: string }>;
  commentCount: number;
  linkedPrs: Array<{ number: number; title: string | null; url: string; state: string | null }>;
  attemptPrs: Array<{ number: number; title: string | null; url: string; state: string | null }>;
}

function comment(n: number, author: string | null = 'octocat'): Record<string, unknown> {
  return {
    author: author === null ? null : { login: author },
    createdAt: `2026-11-2${n}T10:00:00Z`,
    url: `https://github.com/acme/widgets/issues/7#issuecomment-${n}`,
    bodyHTML: `<p>Comment ${n}</p>`,
  };
}

test("the issue endpoint gives the issue's rendered description, its newest comments oldest first, and its Linked PRs", async (t) => {
  const env = setup(t);
  env.setClosedIssues([
    {
      ...ghIssue(7, []),
      state: 'CLOSED',
      bodyHTML: '<p>The <strong>lid</strong> falls off.</p>',
      // GitHub gives `last: 100` oldest first; a ghost account has no author.
      comments: { totalCount: 150, nodes: [comment(1), comment(2, null)] },
      closedByPullRequestsReferences: [
        { number: 80, title: 'Fix the lid', url: 'https://github.com/acme/widgets/pull/80', state: 'MERGED' },
        { number: 81, title: 'Try again', url: 'https://github.com/acme/widgets/pull/81', state: 'CLOSED' },
      ],
    },
  ]);
  const ui = await env.startUi();

  const response = await ui.getJson('api/ticket/issue?repo=acme/widgets&issue=7');

  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body as IssueContentBody, {
    number: 7,
    url: 'https://github.com/acme/widgets/issues/7',
    state: 'CLOSED',
    bodyHTML: '<p>The <strong>lid</strong> falls off.</p>',
    comments: [
      { author: 'octocat', createdAt: '2026-11-21T10:00:00Z', url: 'https://github.com/acme/widgets/issues/7#issuecomment-1', bodyHTML: '<p>Comment 1</p>' },
      { author: null, createdAt: '2026-11-22T10:00:00Z', url: 'https://github.com/acme/widgets/issues/7#issuecomment-2', bodyHTML: '<p>Comment 2</p>' },
    ],
    commentCount: 150,
    linkedPrs: [
      { number: 80, title: 'Fix the lid', url: 'https://github.com/acme/widgets/pull/80', state: 'MERGED' },
      { number: 81, title: 'Try again', url: 'https://github.com/acme/widgets/pull/81', state: 'CLOSED' },
    ],
    attemptPrs: [],
  });
  const calls = env.logs('gh');
  assert.deepEqual(calls.map((call) => call.argv.slice(0, 2)), [['api', 'graphql']], 'one gh call, and no board read');
  const query = calls[0]!.argv.at(-1) ?? '';
  assert.match(query, /comments\(last: 100\)/, 'only the newest 100 comments');
  assert.match(query, /includeClosedPrs: true/, 'closed Linked PRs are listed too');
});

test('the issue endpoint answers 404 for an issue gh cannot find, 502 when gh fails, and 400 for a bad request', async (t) => {
  const env = setup(t);
  env.setClosedIssues([]);
  const ui = await env.startUi();
  assert.equal((await ui.getJson('api/ticket/issue?repo=acme/widgets&issue=9')).status, 404);
  assert.equal((await ui.getJson('api/ticket/issue?repo=acme/widgets')).status, 400);
  assert.equal((await ui.getJson('api/ticket/issue?repo=--help&issue=9')).status, 400);

  const failing = await env.startUi({ env: { STUB_GH_GRAPHQL_FAIL: '1' } });
  const failed = await failing.getJson('api/ticket/issue?repo=acme/widgets&issue=9');
  assert.equal(failed.status, 502);
  assert.match((failed.body as { error: string }).error, /graphql lookup failed/);
});

test("the issue endpoint gives each Attempt PR's live title and state, in the same gh call, leaving out one GitHub can't find", async (t) => {
  const env = setup(t);
  env.setClosedIssues([{ ...ghIssue(7, []), state: 'CLOSED' }]);
  env.setPrs([{ number: 54, title: 'Bolt the lid', url: 'https://github.com/acme/widgets/pull/54', state: 'CLOSED' }]);
  started(env, 'att_1', 7, ago(3));
  observed(env, 'att_1', ago(2.9), { state: 'closed', number: 54 });
  started(env, 'att_2', 7, ago(2));
  observed(env, 'att_2', ago(1.9), { state: 'open', number: 55 });
  const ui = await env.startUi();

  const response = await ui.getJson('api/ticket/issue?repo=acme/widgets&issue=7');

  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual((response.body as IssueContentBody).attemptPrs, [
    { number: 54, title: 'Bolt the lid', url: 'https://github.com/acme/widgets/pull/54', state: 'CLOSED' },
  ]);
  assert.equal(env.logs('gh').length, 1, 'the Attempt PRs ride along in the issue read');
});
