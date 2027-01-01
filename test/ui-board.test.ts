import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createTestEnv, type TestEnv, type UiServer } from './helpers/harness.js';

const DAY = 24 * 60 * 60 * 1000;
const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };
const SONNET_PICK = { name: 'sonnet-high', route: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' } };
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
    branch: 'issue-42',
    route: SONNET,
    tier: 'sonnet-high',
    tags: [],
    ...patch,
  });
}

function ended(env: TestEnv, attempt: string, ts: string, reason: string | null = 'done'): void {
  append(env, 'attempt.ended', ts, { attempt, via: reason === null ? 'sighup' : 'menu', reason, blame: null });
}

/** A collected snapshot whose PR is in `state`; a null state is a PR GitHub could not describe. */
function observed(
  env: TestEnv,
  attempt: string,
  ts: string,
  pr: { state: string | null; mergedAt?: string | null; number?: number } | null,
  patch: Record<string, unknown> = {},
): void {
  const number = pr?.number ?? 50;
  append(env, 'attempt.observed', ts, {
    attempt,
    transcripts: [{ path: `/transcripts/${attempt}.jsonl`, sha256: 'x', subagent: false }],
    followUpTurns: 0,
    commits: { harness: [], hand: [], uncertain: false },
    pr:
      pr === null
        ? null
        : { number, url: `https://github.com/acme/widgets/pull/${number}`, state: pr.state, mergedAt: pr.mergedAt ?? null, mergeSha: null },
    ...patch,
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

function blockedBy(...blockers: Array<[number, 'OPEN' | 'CLOSED']>): Record<string, unknown> {
  return {
    blockedBy: {
      nodes: blockers.map(([number, state]) => ({ number, state, title: `Issue ${number}` })),
      totalCount: blockers.length,
    },
  };
}

interface Card {
  issue: number;
  stage: string;
  [field: string]: unknown;
}

interface BoardBody {
  repo: string;
  asOf: string | null;
  tickets: Card[];
  containers: Array<{
    kind: string;
    number: number;
    session: string | null;
    closed: number;
    subIssues: number[];
    children: Array<{ number: number; session: string | null; blockers: unknown }>;
  }>;
}

async function readBoard(ui: UiServer, repo = 'acme/widgets'): Promise<BoardBody> {
  const response = await ui.getJson(`api/board?repo=${repo}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as BoardBody;
}

function setup(t: TestContext): TestEnv {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  return env;
}

/** Each Ticket's issue number and Ticket stage, in the order the board lists them. */
function stages(board: BoardBody): Array<[number, string]> {
  return board.tickets.map((ticket) => [ticket.issue, ticket.stage]);
}

function card(board: BoardBody, issue: number): Card {
  const found = board.tickets.find((ticket) => ticket.issue === issue);
  assert.ok(found, `#${issue} is on the board; board: ${JSON.stringify(stages(board))}`);
  return found;
}

test('an open issue with no Attempt is Ready or Planning by its triage labels, and a triage label beats ready', async (t) => {
  const env = setup(t);
  env.setIssues([
    ghIssue(1, []),
    ghIssue(2, ['needs-triage']),
    ghIssue(3, ['needs-info', 'bug']),
    ghIssue(4, ['ready-for-agent', 'size:s', 'verifiable:yes'], blockedBy([3, 'OPEN'])),
    ghIssue(5, ['ready-for-agent', 'needs-info']),
    ghIssue(6, ['ready-for-agent', 'bug']),
  ]);

  const board = await readBoard(await env.startUi());

  assert.equal(board.repo, 'acme/widgets');
  assert.equal(board.asOf, null);
  assert.deepEqual(stages(board), [
    [1, 'planning'],
    [2, 'planning'],
    [3, 'planning'],
    [5, 'planning'],
    [4, 'ready'],
    [6, 'ready'],
  ]);
  assert.deepEqual(card(board, 4), {
    key: 'acme/widgets#4',
    repo: 'acme/widgets',
    issue: 4,
    title: 'Issue 4',
    url: 'https://github.com/acme/widgets/issues/4',
    labels: ['ready-for-agent', 'size:s', 'verifiable:yes'],
    stage: 'ready',
    score: { size: 'S', verifiable: true, unscored: false },
    startingTier: { name: 'flash-high', route: { harness: 'dsh-tui', model: 'deepseek-flash', effort: 'high' } },
    blockers: { allClosed: false, open: [{ number: 3, title: 'Issue 3' }] },
    path: [],
    review: null,
    pr: null,
    prLink: null,
    prReadiness: null,
    needsYou: { unmarked: false, graderDisagreement: false, retroCandidate: false },
    session: null,
    lastOutcome: null,
    enteredAt: null,
    elapsedMs: null,
    finished: false,
    attempt: null,
    worktreeKept: null,
    worktreeRemovable: false,
    worktreeRemovedAt: null,
    container: null,
    wayfinder: false,
  });
});

test('a Ready Ticket is scored for the Router, and its blockers are clear only when all are known to be closed', async (t) => {
  const env = setup(t);
  const truncated = ghIssue(13, ['ready-for-agent'], blockedBy([3, 'CLOSED']));
  (truncated['blockedBy'] as { totalCount: number }).totalCount = 2;
  env.setIssues([
    ghIssue(11, ['ready-for-agent', 'size:l'], blockedBy([3, 'CLOSED'], [4, 'OPEN'])),
    ghIssue(12, ['ready-for-agent', 'size:m', 'verifiable:no'], blockedBy([3, 'CLOSED'])),
    truncated,
  ]);

  const board = await readBoard(await env.startUi());

  // Size without Verifiable is unscored: the Router falls back to the unscored rule.
  assert.deepEqual(card(board, 11)['score'], { size: 'L', verifiable: null, unscored: true });
  assert.deepEqual(card(board, 11)['startingTier'], SONNET_PICK);
  assert.deepEqual(card(board, 11)['blockers'], { allClosed: false, open: [{ number: 4, title: 'Issue 4' }] });
  assert.deepEqual(card(board, 12)['blockers'], { allClosed: true, open: [] });
  assert.equal((card(board, 13)['blockers'] as { allClosed: boolean }).allClosed, false, 'gh did not return every blocker');
});

test('the board reads open issues with one gh issue list call and refuses a missing or malformed repo', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, [])]);
  const ui = await env.startUi();

  await readBoard(ui);
  const calls = env.logs('gh');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.argv.slice(0, 6), ['issue', 'list', '--repo', 'acme/widgets', '--state', 'open']);
  assert.match(calls[0]!.argv.at(-1) ?? '', /parent/);

  assert.equal((await ui.getJson('api/board')).status, 400);
  assert.equal((await ui.getJson('api/board?repo=--help')).status, 400);
});

test('containers are never Tickets: maps and specs, newest first, hold their Wayfinder tickets, and each Ticket names its container', async (t) => {
  const env = setup(t);
  const under = (parent: number) => ({ parent: { number: parent } });
  env.setIssues([
    ghIssue(5, ['wayfinder:map'], { subIssuesSummary: { total: 4, completed: 2, percentCompleted: 50 } }),
    ghIssue(6, ['spec', 'ready-for-agent']),
    ghIssue(7, ['ready-for-agent']),
    ghIssue(8, ['ready-for-agent'], under(6)),
    // A Wayfinder ticket with open sub-issues heads its own group, so it is not also a row under its map.
    ghIssue(9, ['wayfinder:grilling'], under(5)),
    ghIssue(10, ['needs-triage'], under(7)),
    ghIssue(11, ['wayfinder:grilling'], { ...under(5), ...blockedBy([3, 'OPEN'], [4, 'CLOSED']) }),
    ghIssue(12, ['spec']),
    // Under a Wayfinder ticket, but with no wayfinder label of its own: a Ticket like any other.
    ghIssue(14, ['ready-for-agent'], under(9)),
    // A wayfinder ticket whose map is not open has no container to sit under.
    ghIssue(15, ['wayfinder:research', 'ready-for-agent'], under(99)),
  ]);

  const board = await readBoard(await env.startUi());

  assert.deepEqual(stages(board), [
    [10, 'planning'],
    [15, 'planning'],
    [8, 'ready'],
    [14, 'ready'],
  ]);
  assert.deepEqual(
    board.tickets.map((ticket) => [ticket.issue, ticket['container'], ticket['wayfinder']]),
    [
      [10, 7, false],
      [15, null, true],
      [8, 6, false],
      [14, 9, false],
    ],
  );
  assert.deepEqual(
    board.containers.map((container) => [container.kind, container.number, container.children.map((child) => child.number)]),
    [
      ['spec', 12, []],
      ['map', 9, []],
      ['spec', 7, []],
      ['spec', 6, []],
      ['map', 5, [11]],
    ],
  );
  assert.deepEqual(board.containers.at(-1), {
    kind: 'map',
    number: 5,
    title: 'Issue 5',
    url: 'https://github.com/acme/widgets/issues/5',
    labels: ['wayfinder:map'],
    session: null,
    closed: 2,
    subIssues: [],
    children: [
      {
        number: 11,
        title: 'Issue 11',
        url: 'https://github.com/acme/widgets/issues/11',
        labels: ['wayfinder:grilling'],
        session: null,
        blockers: { allClosed: false, open: [{ number: 3, title: 'Issue 3' }] },
      },
    ],
  });
  assert.equal(board.containers[0]!.closed, 0, 'no sub-issue summary reads as none closed');
});

test("a container carries its sub-issues in GitHub's order, and its Wayfinder tickets follow it, unplaced ones last by number", async (t) => {
  const env = setup(t);
  const under = (parent: number) => ({ parent: { number: parent } });
  env.setIssues([
    ghIssue(5, ['wayfinder:map'], { subIssues: [13, 11, 8, 12] }),
    ghIssue(6, ['spec']),
    ghIssue(8, ['ready-for-agent'], under(5)),
    ghIssue(11, ['wayfinder:grilling'], under(5)),
    ghIssue(12, ['wayfinder:grilling'], under(5)),
    ghIssue(13, ['wayfinder:research'], under(5)),
    // Missing from the order GitHub gave: it falls to the end, by number.
    ghIssue(10, ['wayfinder:grilling'], under(5)),
    ghIssue(7, ['ready-for-agent'], under(6)),
  ]);

  const board = await readBoard(await env.startUi());

  const map = board.containers.find((container) => container.number === 5)!;
  assert.deepEqual(map.subIssues, [13, 11, 8, 12]);
  assert.deepEqual(map.children.map((child) => child.number), [13, 11, 12, 10]);
  assert.deepEqual(board.containers.find((container) => container.number === 6)!.subIssues, []);
  const lookups = env.logs('gh').filter((call) => call.argv[0] === 'api');
  assert.equal(lookups.length, 1, 'one batched sub-issue read for every container');
  assert.match(lookups[0]!.argv.at(-1) ?? '', /issue5: issue\(number: 5\) \{[^}]*subIssues\(first: 100\)/);
  assert.match(lookups[0]!.argv.at(-1) ?? '', /issue6: issue\(number: 6\)/);
});

test('when the sub-issue order cannot be read, a container\'s Wayfinder tickets are listed by number', async (t) => {
  const env = setup(t);
  const under = (parent: number) => ({ parent: { number: parent } });
  env.setIssues([
    ghIssue(5, ['wayfinder:map'], { subIssues: [12, 11] }),
    ghIssue(11, ['wayfinder:grilling'], under(5)),
    ghIssue(12, ['wayfinder:grilling'], under(5)),
  ]);

  const board = await readBoard(await env.startUi({ env: { STUB_GH_GRAPHQL_FAIL: '1' } }));

  assert.deepEqual(board.containers[0]!.subIssues, []);
  assert.deepEqual(board.containers[0]!.children.map((child) => child.number), [11, 12]);
});

test('an unlabelled sub-issue of a map is a Ticket: Ready by its labels, under its map, never Wayfinder work', async (t) => {
  const env = setup(t);
  env.setIssues([
    ghIssue(5, ['wayfinder:map']),
    ghIssue(20, ['ready-for-agent', 'size:S', 'verifiable:yes'], { parent: { number: 5 } }),
    ghIssue(21, ['wayfinder:decision'], { parent: { number: 5 } }),
    ghIssue(22, ['ready-for-agent'], { parent: { number: 5 } }),
  ]);
  // The ladder reads it like any Ticket: an ended Attempt puts it In review, not back in Planning.
  started(env, 'att_22', 22, ago(1));
  ended(env, 'att_22', ago(0.9));

  const board = await readBoard(await env.startUi());

  assert.deepEqual(
    board.tickets.map((ticket) => [ticket.issue, ticket.stage, ticket['container'], ticket['wayfinder']]),
    [
      [20, 'ready', 5, false],
      [22, 'in-review', 5, false],
    ],
  );
  assert.deepEqual(board.containers[0]!.children.map((child) => child.number), [21]);
});

test('wontfix and ready-for-human issues are off the board, whatever else they are labelled', async (t) => {
  const env = setup(t);
  env.setIssues([
    ghIssue(1, ['ready-for-human']),
    ghIssue(2, ['wontfix', 'ready-for-agent']),
    ghIssue(3, ['wontfix', 'needs-triage']),
    ghIssue(4, ['spec', 'wontfix']),
    ghIssue(5, ['spec']),
    ghIssue(6, ['wontfix'], { parent: { number: 5 } }),
    ghIssue(7, ['ready-for-agent'], { parent: { number: 4 } }),
  ]);

  const board = await readBoard(await env.startUi());

  assert.deepEqual(stages(board), [[7, 'ready']]);
  assert.deepEqual(board.containers.map((container) => [container.number, container.children]), [[5, []]]);
});

test('an open Attempt puts a Ticket in Implementing, whatever its labels, and an open Review puts it In review', async (t) => {
  const env = setup(t);
  env.setIssues([
    ghIssue(1, ['ready-for-agent']),
    ghIssue(2, ['wontfix']),
    ghIssue(3, ['ready-for-agent']),
    ghIssue(4, ['ready-for-human']),
  ]);
  const since = ago(0.5);
  started(env, 'att_1', 1, since);
  started(env, 'att_2', 2, ago(0.25));
  // A done Attempt under Review, and then a newer one abandoned: the open Review still wins.
  started(env, 'att_3', 3, ago(3));
  ended(env, 'att_3', ago(2.9));
  const reviewSince = ago(2);
  reviewStarted(env, 'rev_3', 'att_3', 3, reviewSince);
  started(env, 'att_3b', 3, ago(1));
  ended(env, 'att_3b', ago(0.9), 'abandoned');
  // Hidden with only an ended Attempt: off the board.
  started(env, 'att_4', 4, ago(1));
  ended(env, 'att_4', ago(0.9));

  const board = await readBoard(await env.startUi());

  assert.deepEqual(stages(board), [
    [1, 'implementing'],
    [2, 'implementing'],
    [3, 'in-review'],
  ]);
  const one = card(board, 1);
  assert.deepEqual(one['path'], [
    { attempt: 'att_1', rowName: 'sonnet-high', grade: null, endReason: null, open: true, needsMark: false },
  ]);
  assert.equal(one['enteredAt'], since);
  const ran = one['elapsedMs'] as number;
  assert.ok(ran >= 0.5 * DAY && ran < 0.5 * DAY + 60_000, `ran for ${ran}ms`);
  assert.deepEqual(one['review'], {
    id: null,
    attempt: 'att_1',
    open: false,
    tier: null,
    route: null,
    available: true,
    reason: null,
    resume: null,
    interrupted: false,
  });

  const three = card(board, 3);
  assert.equal(three['enteredAt'], reviewSince);
  assert.deepEqual(three['review'], {
    attempt: 'att_3',
    open: true,
    tier: 'opus-medium',
    route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' },
    available: false,
    reason: 'the Attempt already has a Review',
    id: 'rev_3',
    // The test's Attempts all share one worktree, where Ticket 4's started later.
    resume: { available: false, reason: 'later work has started in its worktree' },
    interrupted: true,
  });
});

test('a done Attempt is In review until it has a Review, then PR open; with no PR known it stays In review', async (t) => {
  const env = setup(t);
  env.setIssues([1, 2, 3, 4, 5].map((number) => ghIssue(number, ['ready-for-agent'])));
  const reviewable = (attempt: string, issue: number, days: number): void => {
    started(env, attempt, issue, ago(days + 0.1));
    ended(env, attempt, ago(days));
  };
  // 1: reviewable with an open PR. 2: reviewable, never collected. 3: reviewable, GitHub found no PR.
  reviewable('att_1', 1, 1);
  observed(env, 'att_1', ago(0.9), { state: 'open' });
  reviewable('att_2', 2, 3);
  reviewable('att_3', 3, 2);
  observed(env, 'att_3', ago(1.9), null);
  // 4: reviewed, PR open. 5: reviewed, but GitHub could not say what the PR is.
  reviewable('att_4', 4, 5);
  observed(env, 'att_4', ago(4.9), { state: 'open', number: 54 });
  reviewStarted(env, 'rev_4', 'att_4', 4, ago(4.8));
  reviewEnded(env, 'rev_4', ago(4.7));
  reviewable('att_5', 5, 4);
  observed(env, 'att_5', ago(3.9), { state: null });
  reviewStarted(env, 'rev_5', 'att_5', 5, ago(3.8));
  reviewEnded(env, 'rev_5', ago(3.7));

  const board = await readBoard(await env.startUi());

  // In review is ordered by how long each has waited, longest first.
  assert.deepEqual(stages(board), [
    [5, 'in-review'],
    [2, 'in-review'],
    [3, 'in-review'],
    [1, 'in-review'],
    [4, 'pr-open'],
  ]);
  assert.deepEqual(card(board, 1)['review'], {
    id: null,
    attempt: 'att_1',
    open: false,
    tier: null,
    route: null,
    available: true,
    reason: null,
    resume: null,
    interrupted: false,
  });
  assert.equal(card(board, 2)['pr'], null);
  assert.equal(card(board, 3)['pr'], null);
  assert.deepEqual(card(board, 4)['pr'], {
    state: 'open',
    number: 54,
    url: 'https://github.com/acme/widgets/pull/54',
    mergedAt: null,
  });
  assert.equal((card(board, 5)['pr'] as { state: unknown }).state, null);
});

test('a Review still running on a Ticket whose PR is open is PR open; without a known open PR it stays In review', async (t) => {
  const env = setup(t);
  env.setIssues([1, 2].map((number) => ghIssue(number, ['ready-for-agent'])));
  for (const [attempt, issue, days] of [['att_1', 1, 2], ['att_2', 2, 3]] as const) {
    started(env, attempt, issue, ago(days + 0.1));
    ended(env, attempt, ago(days));
    reviewStarted(env, `rev_${issue}`, attempt, issue, ago(days - 0.1));
  }
  observed(env, 'att_1', ago(1.5), { state: 'open', number: 61 });

  const board = await readBoard(await env.startUi());

  assert.deepEqual(stages(board), [
    [2, 'in-review'],
    [1, 'pr-open'],
  ]);
  const review = card(board, 1)['review'] as { attempt: string; open: boolean; tier: string | null; available: boolean; reason: string | null };
  assert.equal(review.attempt, 'att_1');
  assert.equal(review.open, true, 'the Review is still running');
  assert.equal(review.tier, 'opus-medium');
  assert.equal(review.available, false);
  assert.equal(review.reason, 'the Attempt already has a Review');
});

test('a merged Ticket shows for seven days, then drops off without returning to Ready', async (t) => {
  const env = setup(t);
  env.setIssues([1, 2, 3, 4, 5, 6].map((number) => ghIssue(number, ['ready-for-agent'])));
  const done = (attempt: string, issue: number, endedDays: number): void => {
    started(env, attempt, issue, ago(endedDays + 0.1));
    ended(env, attempt, ago(endedDays));
  };
  // Merged inside and outside the window, by the PR's own merge time.
  const mergedAt = ago(6);
  done('att_1', 1, 20);
  observed(env, 'att_1', ago(19), { state: 'merged', mergedAt });
  done('att_2', 2, 1);
  observed(env, 'att_2', ago(0.5), { state: 'merged', mergedAt: ago(8) });
  // With no merge time the Attempt's end counts.
  done('att_3', 3, 2);
  observed(env, 'att_3', ago(1.9), { state: 'merged' });
  done('att_4', 4, 9);
  observed(env, 'att_4', ago(0.1), { state: 'merged' });
  // With no end event either, as when only `cph mark` ended it, its newest observation counts.
  started(env, 'att_5', 5, ago(30));
  append(env, 'attempt.annotated', ago(29), { attempt: 'att_5', endReason: 'done' });
  observed(env, 'att_5', ago(4), { state: 'merged' });
  started(env, 'att_6', 6, ago(30));
  append(env, 'attempt.annotated', ago(29), { attempt: 'att_6', endReason: 'done' });
  observed(env, 'att_6', ago(10), { state: 'merged' });

  const board = await readBoard(await env.startUi());

  // Newest merge first.
  assert.deepEqual(stages(board), [
    [3, 'merged'],
    [5, 'merged'],
    [1, 'merged'],
  ]);
  assert.deepEqual(card(board, 1)['pr'], {
    state: 'merged',
    number: 50,
    url: 'https://github.com/acme/widgets/pull/50',
    mergedAt,
  });
  assert.equal(card(board, 1)['enteredAt'], mergedAt, 'Merged is timed by the merge, not the end');
});

test('an escalated or abandoned Attempt, or a PR closed unmerged, returns the Ticket to Ready or Planning', async (t) => {
  const env = setup(t);
  env.setIssues([
    ghIssue(1, ['ready-for-agent']),
    ghIssue(2, ['needs-info']),
    ghIssue(3, ['ready-for-agent']),
    ghIssue(4, ['ready-for-agent', 'needs-triage']),
    ghIssue(5, []),
    ghIssue(6, ['ready-for-agent']),
  ]);
  const escalatedAt = ago(1);
  started(env, 'att_1', 1, ago(2));
  ended(env, 'att_1', escalatedAt, 'escalated');
  started(env, 'att_2', 2, ago(2));
  ended(env, 'att_2', ago(1), 'abandoned');
  // Closed unmerged, whether or not it was reviewed.
  started(env, 'att_3', 3, ago(2));
  ended(env, 'att_3', ago(1.5));
  observed(env, 'att_3', ago(1), { state: 'closed' });
  started(env, 'att_4', 4, ago(2));
  ended(env, 'att_4', ago(1.5));
  reviewStarted(env, 'rev_4', 'att_4', 4, ago(1.4));
  reviewEnded(env, 'rev_4', ago(1.3));
  observed(env, 'att_4', ago(1), { state: 'closed' });
  started(env, 'att_5', 5, ago(2));
  ended(env, 'att_5', ago(1), 'abandoned');
  // Only the newest Attempt, by start time, counts, even when an older one's PR merged.
  started(env, 'att_6b', 6, ago(1));
  ended(env, 'att_6b', ago(0.5), 'abandoned');
  started(env, 'att_6a', 6, ago(3));
  ended(env, 'att_6a', ago(2.5));
  observed(env, 'att_6a', ago(2), { state: 'merged', mergedAt: ago(2) });

  const board = await readBoard(await env.startUi());

  assert.deepEqual(stages(board), [
    [2, 'planning'],
    [4, 'planning'],
    [5, 'planning'],
    [1, 'ready'],
    [3, 'ready'],
    [6, 'ready'],
  ]);
  assert.deepEqual(
    board.tickets.map((ticket) => [ticket.issue, ticket['lastOutcome']]),
    [
      [2, 'abandoned'],
      [4, 'pr-closed'],
      [5, 'abandoned'],
      [1, 'escalated'],
      [3, 'pr-closed'],
      [6, 'abandoned'],
    ],
  );
  assert.equal(card(board, 1)['enteredAt'], escalatedAt);
  assert.deepEqual(
    (card(board, 6)['path'] as Array<{ attempt: string }>).map((step) => step.attempt),
    ['att_6a', 'att_6b'],
  );
});

test('an unmarked Attempt sits In review to be marked, or in Merged once its PR merged in the window', async (t) => {
  const env = setup(t);
  env.setIssues([1, 2, 3].map((number) => ghIssue(number, ['ready-for-agent'])));
  for (const [attempt, issue] of [['att_1', 1], ['att_2', 2], ['att_3', 3]] as const) {
    started(env, attempt, issue, ago(12));
    ended(env, attempt, ago(11), null);
  }
  observed(env, 'att_2', ago(1), { state: 'merged', mergedAt: ago(1) });
  // Merged before the window: it still waits to be marked.
  observed(env, 'att_3', ago(1), { state: 'merged', mergedAt: ago(9) });

  const board = await readBoard(await env.startUi());

  assert.deepEqual(stages(board), [
    [1, 'in-review'],
    [3, 'in-review'],
    [2, 'merged'],
  ]);
  for (const ticket of board.tickets) {
    assert.equal((ticket['path'] as Array<{ needsMark: boolean }>)[0]!.needsMark, true, `#${ticket.issue}`);
    assert.equal((ticket['review'] as { available: boolean }).available, false);
  }
});

test('Implementing lists the longest-running Attempt first', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, []), ghIssue(2, [])]);
  started(env, 'att_1', 1, ago(1));
  started(env, 'att_2', 2, ago(2));

  const board = await readBoard(await env.startUi());

  assert.deepEqual(stages(board), [
    [2, 'implementing'],
    [1, 'implementing'],
  ]);
});

test('a closed issue merged within the window is looked up in the batch, and one merged earlier is not', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, [])]);
  env.setClosedIssues([{ ...ghIssue(7, ['size:s', 'verifiable:yes']), title: 'Closed by its merge' }]);
  const done = (attempt: string, issue: number, mergedDays: number): void => {
    started(env, attempt, issue, ago(mergedDays + 0.2));
    ended(env, attempt, ago(mergedDays + 0.1));
    observed(env, attempt, ago(mergedDays), { state: 'merged', mergedAt: ago(mergedDays) });
  };
  done('att_7', 7, 1);
  done('att_8', 8, 8);
  // Closed with no merge: nothing to show.
  started(env, 'att_9', 9, ago(2));
  ended(env, 'att_9', ago(1), 'abandoned');
  // Another Project's merge is not this board's business.
  started(env, 'att_g', 3, ago(2), { ticket: { repo: 'acme/gadgets', issue: 3, key: 'acme/gadgets#3' } });
  ended(env, 'att_g', ago(1));
  observed(env, 'att_g', ago(1), { state: 'merged', mergedAt: ago(1) });

  const ui = await env.startUi();
  const board = await readBoard(ui);

  assert.deepEqual(stages(board), [
    [1, 'planning'],
    [7, 'merged'],
  ]);
  assert.equal(card(board, 7)['title'], 'Closed by its merge');
  assert.equal(card(board, 7)['url'], 'https://github.com/acme/widgets/issues/7');
  const looked = env.logs('gh').filter((call) => call.argv[0] === 'api');
  assert.equal(looked.length, 1);
  const query = looked[0]!.argv.at(-1) ?? '';
  assert.match(query, /issue7: issue\(number: 7\)/);
  assert.doesNotMatch(query, /issue8|issue\(number: 8\)/, 'an issue merged outside the window is not asked for');
});

test('a board read with several closed issues makes one batched gh call, keeping their labels and blockers', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, [])]);
  env.setClosedIssues([
    ghIssue(7, ['ready-for-agent', 'size:s', 'verifiable:yes']),
    ghIssue(8, ['ready-for-agent'], blockedBy([3, 'OPEN'])),
  ]);
  const done = (attempt: string, issue: number): void => {
    started(env, attempt, issue, ago(1.2));
    ended(env, attempt, ago(1.1));
    observed(env, attempt, ago(1), { state: 'merged', mergedAt: ago(1) });
  };
  done('att_7', 7);
  done('att_8', 8);

  const board = await readBoard(await env.startUi());

  assert.deepEqual(
    board.tickets.map((ticket) => ticket.issue).sort((left, right) => left - right),
    [1, 7, 8],
  );
  assert.deepEqual(card(board, 7)['labels'], ['ready-for-agent', 'size:s', 'verifiable:yes']);
  assert.deepEqual(card(board, 8)['blockers'], { allClosed: false, open: [{ number: 3, title: 'Issue 3' }] });

  const calls = env.logs('gh');
  assert.deepEqual(
    calls.map((call) => call.argv.slice(0, 2)),
    [
      ['issue', 'list'],
      ['api', 'graphql'],
    ],
    'one open-issue list and one batched closed lookup',
  );
  const query = calls[1]!.argv.at(-1) ?? '';
  assert.match(query, /issue7: issue\(number: 7\)/);
  assert.match(query, /issue8: issue\(number: 8\)/);
});

test('a board read with no closed issues to show makes one gh call', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, [])]);

  await readBoard(await env.startUi());

  assert.deepEqual(env.logs('gh').map((call) => call.argv.slice(0, 2)), [['issue', 'list']]);
});

test('a closed issue with an Attempt still in flight is shown, under the title it was started with if gh cannot give it', async (t) => {
  const env = setup(t);
  env.setIssues([]);
  started(env, 'att_7', 7, ago(1));
  // The batch gives nothing for #7, as a deleted issue's lookup would.
  env.setClosedIssues([]);

  const board = await readBoard(await env.startUi());

  assert.deepEqual(stages(board), [[7, 'implementing']]);
  assert.equal(card(board, 7)['title'], 'Recorded title 7');
  assert.equal(card(board, 7)['url'], 'https://github.com/acme/widgets/issues/7');
});

test('a closed issue gh cannot give does not cost the others in its batch', async (t) => {
  const env = setup(t);
  env.setIssues([]);
  started(env, 'att_7', 7, ago(1));
  started(env, 'att_8', 8, ago(1));
  env.setClosedIssues([{ ...ghIssue(7, ['size:s']), title: 'Still there' }]);

  const board = await readBoard(await env.startUi());

  assert.equal(card(board, 7)['title'], 'Still there');
  assert.deepEqual(card(board, 7)['labels'], ['size:s']);
  assert.equal(card(board, 8)['title'], 'Recorded title 8');
});

test('when the whole batched closed lookup fails, the board still shows the recorded titles', async (t) => {
  const env = setup(t);
  env.setIssues([]);
  started(env, 'att_7', 7, ago(1));

  const board = await readBoard(await env.startUi({ env: { STUB_GH_GRAPHQL_FAIL: '1' } }));

  assert.deepEqual(stages(board), [[7, 'implementing']]);
  assert.equal(card(board, 7)['title'], 'Recorded title 7');
});

test('Needs-you flags are looked for in every Attempt of a Ticket and never move it', async (t) => {
  const env = setup(t);
  env.setIssues([1, 2, 3, 4].map((number) => ghIssue(number, ['ready-for-agent'])));
  const abandoned = (attempt: string, issue: number, days: number): void => {
    started(env, attempt, issue, ago(days + 0.1));
    ended(env, attempt, ago(days), 'abandoned');
  };
  const verdict = (attempt: string, grade: string, blame: string, promptVersion = 1): void =>
    append(env, 'grader.verdict', ago(1), { attempt, run: `run_${attempt}`, grade, blame, reason: 'because', confidence: 'high', promptVersion });
  // 1: an old unmarked Attempt, long outside any Report window.
  started(env, 'att_1a', 1, ago(200));
  ended(env, 'att_1a', ago(199), null);
  abandoned('att_1b', 1, 1);
  // 2: the grader disagrees with an older Attempt's Grade. 3: it blames the environment.
  abandoned('att_2a', 2, 100);
  verdict('att_2a', 'assisted', 'route');
  abandoned('att_2b', 2, 1);
  abandoned('att_3', 3, 1);
  verdict('att_3', 'failed', 'environment');
  // 4: a verdict from an older prompt counts for nothing.
  abandoned('att_4', 4, 1);
  verdict('att_4', 'clean', 'environment', 0);

  const board = await readBoard(await env.startUi());

  assert.deepEqual(
    board.tickets.map((ticket) => [ticket.issue, ticket.stage, ticket['needsYou']]),
    [
      [1, 'ready', { unmarked: true, graderDisagreement: false, retroCandidate: false }],
      [2, 'ready', { unmarked: false, graderDisagreement: true, retroCandidate: false }],
      [3, 'ready', { unmarked: false, graderDisagreement: false, retroCandidate: true }],
      [4, 'ready', { unmarked: false, graderDisagreement: false, retroCandidate: false }],
    ],
  );
  assert.equal((card(board, 2)['path'] as Array<{ grade: string }>)[0]!.grade, 'failed');
});

test('an open Planning session shows on its Ticket and on a container child, and an ended one does not', async (t) => {
  const env = setup(t);
  env.setIssues([
    ghIssue(1, []),
    ghIssue(2, []),
    ghIssue(5, ['wayfinder:map']),
    ghIssue(9, ['wayfinder:grilling'], { parent: { number: 5 } }),
    ghIssue(10, []),
  ]);
  const session = (id: string, kind: string, issue: number, repo = 'acme/widgets'): void =>
    append(env, 'session.started', ago(1), { session: id, kind, project: { repo }, issue, worktree: env.worktree, route: SONNET });
  session('ses_1', 'triage', 1);
  session('ses_2', 'grill', 2);
  append(env, 'session.ended', ago(0.5), { session: 'ses_2' });
  session('ses_9', 'grill', 9);
  session('ses_other', 'triage', 10, 'acme/gadgets');

  const board = await readBoard(await env.startUi());

  assert.deepEqual(
    board.tickets.map((ticket) => [ticket.issue, ticket['session']]),
    [
      [1, 'triage'],
      [2, null],
      [10, null],
    ],
  );
  assert.deepEqual(board.containers[0]!.children.map((child) => [child.number, child.session]), [[9, 'grill']]);
});

test('asOf is the newest observation of this Project, and reading the board collects nothing', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, [])]);
  started(env, 'att_1', 1, ago(3));
  ended(env, 'att_1', ago(2));
  const newest = ago(1);
  observed(env, 'att_1', newest, { state: 'open' });
  append(env, 'session.started', ago(5), { session: 'ses_1', kind: 'triage', project: { repo: 'acme/widgets' }, issue: 1, worktree: env.worktree, route: SONNET });
  append(env, 'session.observed', ago(4), { session: 'ses_1' });
  started(env, 'att_g', 2, ago(3), { ticket: { repo: 'acme/gadgets', issue: 2, key: 'acme/gadgets#2' } });
  observed(env, 'att_g', ago(0.1), { state: 'open' });
  const logged = env.events().length;

  const ui = await env.startUi();
  assert.equal((await readBoard(ui)).asOf, newest);
  await readBoard(ui);

  assert.equal(env.events().length, logged, 'a plain read appends no event');
});

test('refreshing the board collects only that Project and answers with the new board', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, [])]);
  env.setPrs([
    { number: 61, url: 'https://github.com/acme/widgets/pull/61', state: 'OPEN', mergedAt: null, mergeCommit: null, commits: [] },
  ]);
  const gadgets = { repo: 'acme/gadgets', issue: 2, key: 'acme/gadgets#2' };
  started(env, 'att_w', 1, ago(2));
  ended(env, 'att_w', ago(1.9));
  reviewStarted(env, 'rev_w', 'att_w', 1, ago(1.8));
  reviewEnded(env, 'rev_w', ago(1.7));
  started(env, 'att_g', 2, ago(2), { ticket: gadgets });
  ended(env, 'att_g', ago(1.9));
  for (const [session, repo] of [['ses_w', 'acme/widgets'], ['ses_g', 'acme/gadgets']] as const) {
    append(env, 'session.started', ago(1), { session, kind: 'triage', project: { repo }, issue: null, worktree: `${env.root}/${session}`, route: SONNET });
  }
  const logged = env.events().length;

  const ui = await env.startUi();
  const before = await readBoard(ui);
  assert.equal(before.asOf, null);
  assert.deepEqual(stages(before), [[1, 'in-review']]);

  const response = await ui.postJson('api/board/refresh', { repo: 'acme/widgets' });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const after = response.body as BoardBody;

  const collected = env.events().slice(logged);
  assert.deepEqual(
    collected.map((event) => [event['type'], event['attempt'] ?? event['review'] ?? event['session']]),
    [
      ['attempt.observed', 'att_w'],
      ['review.observed', 'rev_w'],
      ['session.observed', 'ses_w'],
    ],
  );
  assert.equal(after.asOf, collected.at(-1)!['ts']);
  assert.deepEqual(stages(after), [[1, 'pr-open']]);
});

test('a board refresh must name a GitHub repo', async (t) => {
  const env = setup(t);
  const ui = await env.startUi();

  for (const body of [{}, { repo: '--help' }, { repo: 7 }, []]) {
    const response = await ui.postJson('api/board/refresh', body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
});

test('Wayfinder work stays in Planning whatever its Attempts say, even one the ladder would drop', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, ['wayfinder:task', 'ready-for-agent']), ghIssue(2, ['wayfinder:task'])]);
  started(env, 'att_1', 1, ago(20));
  ended(env, 'att_1', ago(19));
  observed(env, 'att_1', ago(18), { state: 'merged', mergedAt: ago(18) });
  started(env, 'att_2', 2, ago(1));

  const board = await readBoard(await env.startUi());

  assert.deepEqual(stages(board), [
    [1, 'planning'],
    [2, 'planning'],
  ]);
  assert.equal(card(board, 2)['elapsedMs'], null);
});

test('a card carries the Attempt its actions are about: the one in flight, else under Review, else the newest', async (t) => {
  const env = setup(t);
  env.setIssues([1, 2, 3].map((number) => ghIssue(number, ['ready-for-agent'])));
  const since = ago(0.5);
  started(env, 'att_1', 1, since);
  // 2: an older Attempt under Review outranks a newer abandoned one.
  started(env, 'att_2', 2, ago(3));
  ended(env, 'att_2', ago(2.9));
  reviewStarted(env, 'rev_2', 'att_2', 2, ago(2));
  started(env, 'att_2b', 2, ago(1));
  ended(env, 'att_2b', ago(0.9), 'abandoned');
  started(env, 'att_3', 3, ago(2));
  ended(env, 'att_3', ago(1), null);

  const board = await readBoard(await env.startUi());

  assert.deepEqual(card(board, 1)['attempt'], {
    id: 'att_1',
    ticket: 'acme/widgets#1',
    repo: 'acme/widgets',
    issue: 1,
    kind: 'implement',
    tier: 'sonnet-high',
    route: { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' },
    startedAt: since,
    worktree: env.worktree,
    endedAt: null,
    inFlight: true,
    endReason: null,
    review: { available: true, reason: null },
    escalation: { refused: null, tiers: ['opus-medium', 'opus-high'] },
    finished: false,
    needsMark: false,
    blame: null,
    note: null,
    resume: { available: true, reason: null },
    interrupted: true,
  });
  const acting = (issue: number) => card(board, issue)['attempt'] as { id: string; review: unknown };
  assert.equal(acting(2).id, 'att_2');
  assert.equal(acting(3).id, 'att_3');
  assert.deepEqual(acting(3).review, { available: false, reason: 'the Attempt ended with no end reason; mark it done first' });
});

/** GitHub's Linked PRs on an issue, as `gh issue list --json closedByPullRequestsReferences` gives them. */
function linkedPrs(...numbers: number[]): Record<string, unknown> {
  return {
    closedByPullRequestsReferences: numbers.map((number) => ({
      id: `PR_${number}`,
      number,
      repository: { id: 'R_1', name: 'widgets', owner: { id: 'U_1', login: 'acme' } },
      url: `https://github.com/acme/widgets/pull/${number}`,
    })),
  };
}

test('every card with a PR links one, preferring the newest Attempt PR over a Linked PR, and a Linked PR never moves its stage', async (t) => {
  const env = setup(t);
  env.setIssues([
    // 1: Ready, with only a hand-opened Linked PR. 2: Planning, two Linked PRs: the newest is linked.
    ghIssue(1, ['ready-for-agent'], linkedPrs(80)),
    ghIssue(2, [], linkedPrs(81, 83)),
    // 3: In flight with no PR of its own yet. 4: In review, its Attempt's PR beats the Linked one.
    ghIssue(3, ['ready-for-agent'], linkedPrs(84)),
    ghIssue(4, ['ready-for-agent'], linkedPrs(85)),
    // 5: no PR anywhere.
    ghIssue(5, ['ready-for-agent']),
  ]);
  started(env, 'att_3', 3, ago(0.5));
  started(env, 'att_4', 4, ago(1.1));
  ended(env, 'att_4', ago(1));
  observed(env, 'att_4', ago(0.9), { state: 'open', number: 54 });

  const ui = await env.startUi();
  const board = await readBoard(ui);

  assert.deepEqual(stages(board), [
    [2, 'planning'],
    [1, 'ready'],
    [5, 'ready'],
    [3, 'implementing'],
    [4, 'in-review'],
  ]);
  assert.deepEqual(card(board, 1)['prLink'], { number: 80, url: 'https://github.com/acme/widgets/pull/80' });
  assert.deepEqual(card(board, 2)['prLink'], { number: 83, url: 'https://github.com/acme/widgets/pull/83' });
  assert.deepEqual(card(board, 3)['prLink'], { number: 84, url: 'https://github.com/acme/widgets/pull/84' });
  assert.deepEqual(card(board, 4)['prLink'], { number: 54, url: 'https://github.com/acme/widgets/pull/54' });
  assert.equal(card(board, 5)['prLink'], null);
  // A Linked PR is display only: the Attempt's own PR is still the only one the card's pr reads.
  assert.equal(card(board, 1)['pr'], null);
  // The one other call is PR readiness's.
  const others = env.logs('gh').filter((call) => !call.argv.some((arg) => arg.includes('mergeStateStatus')));
  assert.equal(others.length, 1, 'Linked PRs come from the one gh issue list call');
  assert.match(env.logs('gh')[0]!.argv.at(-1) ?? '', /closedByPullRequestsReferences/);
});
