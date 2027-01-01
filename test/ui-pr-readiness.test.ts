import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { GithubCache } from '../src/github-cache.js';
import { SessionFixture } from './helpers/claude-transcript.js';
import { createTestEnv, type StubCall, type TestEnv, type UiServer } from './helpers/harness.js';

const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };
const T0 = Date.now() - 60 * 60 * 1000;
/** The harness turns the cache off; this turns it on, longer than PR readiness is ever kept. */
const CACHED = { CPH_GITHUB_CACHE_MS: '600000' };

let seq = 0;
function append(env: TestEnv, type: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_pr_${seq}`, ts: new Date(T0 + seq * 1000).toISOString(), type, ...body });
}

function prUrl(number: number, repo = 'acme/widgets'): string {
  return `https://github.com/${repo}/pull/${number}`;
}

/** An ended Attempt on `issue` whose newest snapshot saw PR `number` in `state`. */
function attemptWithPr(env: TestEnv, issue: number, number: number, state: string | null = 'open', end = true): void {
  const attempt = `att_${issue}`;
  append(env, 'attempt.started', {
    attempt,
    ticket: { repo: 'acme/widgets', issue, key: `acme/widgets#${issue}` },
    phase: 'build',
    kind: 'implement',
    spec: { title: `Issue ${issue}`, bodySha256: 'x', issueUpdatedAt: new Date(T0).toISOString() },
    worktree: env.worktree,
    branch: 'issue-42',
    route: SONNET,
    tier: 'sonnet-high',
    tags: [],
  });
  if (end) {
    append(env, 'attempt.ended', { attempt, via: 'menu', reason: 'done', blame: null });
  }
  append(env, 'attempt.observed', {
    attempt,
    transcripts: [],
    followUpTurns: 0,
    commits: { harness: [], hand: [], uncertain: false },
    pr: { number, url: prUrl(number), state, mergedAt: null, mergeSha: null },
  });
}

function ghIssue(number: number, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: `Issue ${number}`,
    url: `https://github.com/acme/widgets/issues/${number}`,
    labels: [{ name: 'ready-for-agent' }],
    blockedBy: { nodes: [], totalCount: 0 },
    parent: null,
    ...patch,
  };
}

function linked(number: number, repo?: string): Record<string, unknown> {
  return { closedByPullRequestsReferences: [{ number, url: prUrl(number, repo) }] };
}

/** A PR node as GraphQL gives it: clean, with no checks and no review decision, but for `patch`. */
function ghPr(patch: Record<string, unknown> = {}, ci: string | null = null): Record<string, unknown> {
  return {
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    baseRefName: 'main',
    reviewThreads: { totalCount: 0, nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: ci === null ? null : { state: ci } } }] },
    ...patch,
  };
}

function setup(t: TestContext): TestEnv {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  return env;
}

interface Readiness {
  verdict: string;
  reasons: string[];
  facts: Record<string, unknown> | null;
}

interface Card {
  issue: number;
  stage: string;
  prReadiness: Readiness | null;
}

async function cards(ui: UiServer): Promise<Map<number, Card>> {
  const response = await ui.getJson('api/board?repo=acme/widgets');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return new Map((response.body as { tickets: Card[] }).tickets.map((card) => [card.issue, card]));
}

/** What a card's readiness says, or null when it has none. */
async function said(ui: UiServer, issue: number): Promise<[string, string[]] | null> {
  const found = (await cards(ui)).get(issue);
  assert.ok(found, `#${issue} is on the board`);
  return found.prReadiness === null ? null : [found.prReadiness.verdict, found.prReadiness.reasons];
}

const isReadinessRead = (call: StubCall): boolean => call.argv.some((arg) => arg.includes('mergeStateStatus'));
const readinessReads = (env: TestEnv): StubCall[] => env.ghCalls().filter(isReadinessRead);

test('a board with several open PRs, in more than one repo, reads them all in one extra gh call', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1), ghIssue(2, linked(82)), ghIssue(3, linked(9, 'other/gadgets')), ghIssue(4)]);
  attemptWithPr(env, 4, 84);
  env.setPrFacts({
    'acme/widgets#82': ghPr(),
    'other/gadgets#9': ghPr({ isDraft: true }, 'FAILURE'),
    'acme/widgets#84': ghPr({ reviewThreads: { nodes: [{ isResolved: false }, { isResolved: true }, { isResolved: false }] } }, 'SUCCESS'),
  });

  const board = await cards(await env.startUi());

  assert.equal(readinessReads(env).length, 1);
  assert.equal(board.get(1)?.prReadiness, null);
  assert.deepEqual(board.get(2)?.prReadiness, {
    verdict: 'ready',
    reasons: ['Ready to merge'],
    facts: { state: 'OPEN', ci: null, mergeable: 'MERGEABLE', mergeState: 'CLEAN', reviewDecision: null, draft: false, unresolvedThreads: 0, threadsUnread: false, baseRef: 'main' },
  });
  assert.deepEqual(board.get(3)?.prReadiness?.reasons, ['CI failed', 'Draft']);
  assert.deepEqual(board.get(4)?.prReadiness?.reasons, ['2 unresolved threads']);
  assert.equal(board.get(4)?.prReadiness?.facts?.['ci'], 'SUCCESS');
});

test('a board with no PR that might be open makes no extra gh call', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1), ghIssue(2), ghIssue(3)]);
  attemptWithPr(env, 2, 82, 'closed');
  // The same PR, linked by hand: cph already knows it is closed.
  env.setIssues([ghIssue(1), ghIssue(2, linked(82)), ghIssue(3)]);
  attemptWithPr(env, 3, 83, 'merged');
  const ui = await env.startUi();

  const board = await cards(ui);

  assert.deepEqual([...board.values()].map((card) => card.prReadiness).filter((readiness) => readiness !== null), []);
  assert.deepEqual(readinessReads(env), []);
});

const OPUS = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-opus-5-5', effort: 'high' };

/** An in-flight Review over `attempt`, reading its transcript from the session `sessionId`. */
function reviewing(env: TestEnv, issue: number, sessionId: string): void {
  append(env, 'review.started', {
    review: 'rev_1',
    attempt: `att_${issue}`,
    ticket: { repo: 'acme/widgets', issue, key: `acme/widgets#${issue}` },
    worktree: env.worktree,
    branch: 'issue-42',
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId, claudeConfigDir: env.claudeConfig },
    route: OPUS,
    tier: 'opus-high',
  });
}

test('a clean PR waits on an in-flight Review until it is Finished', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(5)]);
  attemptWithPr(env, 5, 85);
  reviewing(env, 5, 'rev-session');
  env.setPrFacts({ 'acme/widgets#85': ghPr() });
  const ui = await env.startUi({ env: { CPH_UI_WATCH_MS: '0' } });

  assert.deepEqual(await said(ui, 5), ['waiting', ['Review in flight']]);

  new SessionFixture(env.claudeConfig, env.worktree, 'rev-session')
    .skill(new Date(Date.now() - 1000).toISOString(), 'review', '5')
    .said(new Date().toISOString(), 'Defects fixed: 0\nJudgement calls applied: 0\nReview result: fixed 0, judgement calls 0')
    .write();

  assert.deepEqual(await said(ui, 5), ['ready', ['Ready to merge']]);
});

test('an Attempt PR merged or closed on GitHub says so until a Refresh, which moves its Ticket on', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(6), ghIssue(7)]);
  attemptWithPr(env, 6, 86);
  attemptWithPr(env, 7, 87, null);
  env.setPrFacts({ 'acme/widgets#86': ghPr({ state: 'MERGED' }), 'acme/widgets#87': ghPr({ state: 'CLOSED' }) });
  const merged = { number: 86, url: prUrl(86), state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: null, commits: [] };
  env.setPrs([merged, { number: 87, url: prUrl(87), state: 'CLOSED', mergedAt: null, mergeCommit: null, commits: [] }]);
  const ui = await env.startUi({ env: { CPH_UI_WATCH_MS: '0' } });

  assert.deepEqual(await said(ui, 6), ['merged', ['Merged on GitHub']]);
  assert.deepEqual(await said(ui, 7), ['closed', ['Closed on GitHub']]);
  assert.equal((await cards(ui)).get(6)?.stage, 'in-review', 'only a Refresh moves the Ticket');

  const asked = readinessReads(env).length;
  assert.equal((await ui.postJson('api/board/refresh', { repo: 'acme/widgets' })).status, 200);

  assert.equal((await cards(ui)).get(6)?.stage, 'merged');
  assert.equal(await said(ui, 6), null);
  assert.equal(await said(ui, 7), null);
  assert.equal(readinessReads(env).length, asked, 'neither PR might be open any more');
});

test('a Linked PR has a readiness while it is open, and none once it is merged or closed', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, linked(81)), ghIssue(2, linked(82)), ghIssue(3, linked(83))]);
  env.setPrFacts({
    'acme/widgets#81': ghPr({ mergeable: 'CONFLICTING' }),
    'acme/widgets#82': ghPr({ state: 'MERGED' }),
    'acme/widgets#83': ghPr({ state: 'CLOSED' }),
  });
  const ui = await env.startUi();

  assert.deepEqual(await said(ui, 1), ['blocked', ['Conflicts']]);
  assert.equal(await said(ui, 2), null);
  assert.equal(await said(ui, 3), null);
});

test('a merged PR no Refresh would collect, an abandoned Attempt\'s, has no readiness', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(6)]);
  attemptWithPr(env, 6, 86, 'open', false);
  append(env, 'attempt.ended', { attempt: 'att_6', via: 'menu', reason: 'abandoned', blame: 'human' });
  env.setPrFacts({ 'acme/widgets#86': ghPr({ state: 'MERGED' }) });

  assert.equal(await said(await env.startUi({ env: { CPH_UI_WATCH_MS: '0' } }), 6), null);
});

test('an earlier Attempt\'s PR, linked while a newer Attempt has none, is still an Attempt\'s PR', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(6, linked(86))]);
  attemptWithPr(env, 6, 86);
  append(env, 'attempt.started', {
    attempt: 'att_6b',
    ticket: { repo: 'acme/widgets', issue: 6, key: 'acme/widgets#6' },
    phase: 'build',
    kind: 'implement',
    spec: { title: 'Issue 6', bodySha256: 'x', issueUpdatedAt: new Date(T0).toISOString() },
    worktree: env.worktree,
    branch: 'issue-42',
    route: SONNET,
    tier: 'sonnet-high',
    tags: [],
  });
  env.setPrFacts({ 'acme/widgets#86': ghPr({ state: 'MERGED' }) });

  assert.deepEqual(await said(await env.startUi({ env: { CPH_UI_WATCH_MS: '0' } }), 6), ['merged', ['Merged on GitHub']]);
});

test('a PR GitHub answers only in part is unknown, never ready', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, linked(81)), ghIssue(2, linked(82)), ghIssue(3, linked(83))]);
  env.setPrFacts({
    'acme/widgets#81': { ...ghPr({}, 'FAILURE'), refused: ['commits'] },
    'acme/widgets#82': { ...ghPr(), refused: ['reviewThreads'] },
    'acme/widgets#83': ghPr(),
  });
  const ui = await env.startUi();

  assert.deepEqual(await said(ui, 1), ['unknown', ['PR status unknown']]);
  assert.deepEqual(await said(ui, 2), ['unknown', ['PR status unknown']]);
  assert.deepEqual(await said(ui, 3), ['ready', ['Ready to merge']]);
});

test('a PR with more review threads than are read does not read ready', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, linked(81))]);
  env.setPrFacts({ 'acme/widgets#81': ghPr({ reviewThreads: { totalCount: 101, nodes: [{ isResolved: true }] } }) });

  assert.deepEqual(await said(await env.startUi(), 1), ['unknown', ['Over 100 review threads']]);
});

// The cache.

test('a second read makes no extra call, a Refresh does, and the Ticket detail page shares the read', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, linked(81)), ghIssue(2, linked(82))]);
  env.setPrFacts({ 'acme/widgets#81': ghPr(), 'acme/widgets#82': ghPr({}, 'PENDING') });
  const ui = await env.startUi({ env: CACHED });
  await cards(ui);

  env.setPrFacts({ 'acme/widgets#81': ghPr({ isDraft: true }), 'acme/widgets#82': ghPr() });
  assert.deepEqual(await said(ui, 1), ['ready', ['Ready to merge']]);
  const detail = await ui.getJson('api/ticket?repo=acme/widgets&issue=2');
  assert.deepEqual((detail.body as Card).prReadiness?.reasons, ['CI running']);
  assert.equal(readinessReads(env).length, 1);

  assert.equal((await ui.postJson('api/board/refresh', { repo: 'acme/widgets' })).status, 200);
  assert.equal(readinessReads(env).length, 2);
  assert.deepEqual(await said(ui, 1), ['blocked', ['Draft']]);
  assert.equal(readinessReads(env).length, 2);
});

test('a Refresh rereads a Linked PR in another repo', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(3, linked(9, 'other/gadgets'))]);
  env.setPrFacts({ 'other/gadgets#9': ghPr() });
  const ui = await env.startUi({ env: CACHED });
  await cards(ui);

  env.setPrFacts({ 'other/gadgets#9': ghPr({ isDraft: true }) });
  assert.equal((await ui.postJson('api/board/refresh', { repo: 'acme/widgets' })).status, 200);

  assert.deepEqual(await said(ui, 3), ['blocked', ['Draft']]);
});

test('a PR GitHub does not find is unknown, and that answer is kept like any other', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, linked(81)), ghIssue(2, linked(404))]);
  env.setPrFacts({ 'acme/widgets#81': ghPr() });
  const ui = await env.startUi({ env: CACHED });

  assert.deepEqual(await said(ui, 1), ['ready', ['Ready to merge']]);
  assert.deepEqual(await said(ui, 2), ['unknown', ['PR status unknown']]);
  assert.equal(readinessReads(env).length, 1);
});

test('a PR GitHub failed to answer for is not kept, and is asked for again', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, linked(81)), ghIssue(2, linked(82))]);
  env.setPrFacts({ 'acme/widgets#81': ghPr(), 'acme/widgets#82': { ...ghPr(), refused: [] } });
  const ui = await env.startUi({ env: CACHED });
  assert.deepEqual(await said(ui, 2), ['unknown', ['PR status unknown']]);

  env.setPrFacts({ 'acme/widgets#81': ghPr(), 'acme/widgets#82': ghPr() });

  assert.deepEqual(await said(ui, 2), ['ready', ['Ready to merge']]);
  assert.equal(readinessReads(env).length, 2);
});

test('when the read fails the board and Ticket still answer, say unknown, and ask again next time', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, linked(81))]);
  env.setPrFacts('fails');
  const ui = await env.startUi({ env: CACHED });

  assert.deepEqual(await said(ui, 1), ['unknown', ['PR status unknown']]);
  const detail = await ui.getJson('api/ticket?repo=acme/widgets&issue=1');
  assert.equal((detail.body as Card).prReadiness?.verdict, 'unknown');
  assert.equal(readinessReads(env).length, 2);

  env.setPrFacts({ 'acme/widgets#81': ghPr() });
  assert.deepEqual(await said(ui, 1), ['ready', ['Ready to merge']]);
});

test('while cph holds off GitHub after a rate limit, the last read still answers', async (t) => {
  const env = setup(t);
  env.setIssues([ghIssue(1, linked(81))]);
  env.setPrFacts({ 'acme/widgets#81': ghPr() });
  const ui = await env.startUi({ env: CACHED });
  await cards(ui);

  env.setGhRateLimited('HTTP 403: You have exceeded a secondary rate limit.');
  assert.equal((await ui.postJson('api/score', { repo: 'acme/widgets', issue: 1, size: 'M', verifiable: true })).status, 502);
  const calls = env.ghCalls().length;

  assert.deepEqual(await said(ui, 1), ['ready', ['Ready to merge']]);
  assert.equal(env.ghCalls().length, calls);
});

test('the 60-second lifetime ends: a later read asks again, and a shorter CPH_GITHUB_CACHE_MS ends it sooner', (t) => {
  const env = setup(t);
  env.setPrFacts({ 'acme/widgets#81': ghPr() });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const prs = [{ repo: 'acme/widgets', number: 81 }];
  const read = (cache: GithubCache, patch: Record<string, string> = {}): void => {
    assert.equal(cache.prFacts('acme/widgets', prs, { ...env.env(), ...CACHED, ...patch }, env.worktree).size, 1);
  };

  const cache = new GithubCache();
  read(cache);
  t.mock.timers.tick(59_000);
  read(cache);
  assert.equal(readinessReads(env).length, 1);
  t.mock.timers.tick(2_000);
  read(cache);
  assert.equal(readinessReads(env).length, 2);

  const short = new GithubCache();
  read(short, { CPH_GITHUB_CACHE_MS: '5000' });
  t.mock.timers.tick(6_000);
  read(short, { CPH_GITHUB_CACHE_MS: '5000' });
  assert.equal(readinessReads(env).length, 4);

  const off = new GithubCache();
  read(off, { CPH_GITHUB_CACHE_MS: '0' });
  read(off, { CPH_GITHUB_CACHE_MS: '0' });
  assert.equal(readinessReads(env).length, 6);
});
