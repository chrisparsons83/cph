import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { createTestEnv, type StubCall, type TestEnv, type UiServer } from './helpers/harness.js';

const PLANNING = { harness: 'claude-code', model: 'claude-opus-5-6', effort: 'medium' };
const MINUTE = 60 * 1000;

let seq = 0;
function ago(minutes: number): string {
  return new Date(Date.now() - minutes * MINUTE).toISOString();
}

function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_w${seq}`, ts, type, ...body });
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

interface Fixture {
  env: TestEnv;
  /** The same-repo PR branch's head, as pushed to origin. */
  featureHead: string;
}

/**
 * acme/widgets as an Orca Project whose main worktree has an `origin` holding `main` and the
 * same-repo PR branch `feature-7`, one commit past main.
 */
function setup(t: TestContext): Fixture {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const origin = join(env.root, 'origin.git');
  git(env.root, 'init', '-q', '--bare', origin);
  git(env.worktree, 'checkout', '-q', 'main');
  git(env.worktree, 'remote', 'add', 'origin', origin);
  git(env.worktree, 'push', '-q', 'origin', 'main');
  git(env.worktree, 'fetch', '-q', 'origin');
  git(env.worktree, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(env.worktree, 'checkout', '-q', '-b', 'feature-7', 'main');
  git(env.worktree, 'commit', '-q', '--allow-empty', '-m', 'their work');
  const featureHead = git(env.worktree, 'rev-parse', 'HEAD');
  git(env.worktree, 'push', '-q', 'origin', 'feature-7');
  git(env.worktree, 'checkout', '-q', 'main');
  git(env.worktree, 'branch', '-q', '-D', 'feature-7');
  env.setRepos([
    { id: 'repo-1', displayName: 'widgets', path: env.worktree, gitRemoteIdentity: { canonicalKey: 'github.com/acme/widgets' } },
  ]);
  env.setWorktree({ linkedIssue: null });
  env.setWorktrees([{ id: `repo-1::${env.worktree}`, path: env.worktree, branch: 'refs/heads/main', isMainWorktree: true }]);
  return { env, featureHead };
}

/** One Outside PR as the search gives it. */
function pr(number: number, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: `PR ${number}`,
    url: `https://github.com/acme/widgets/pull/${number}`,
    isDraft: false,
    updatedAt: '2026-12-10T00:00:00Z',
    additions: 5,
    deletions: 1,
    isCrossRepository: false,
    headRefName: `feature-${number}`,
    headRefOid: 'f'.repeat(40),
    repository: { nameWithOwner: 'acme/widgets' },
    author: { __typename: 'User', login: 'teammate' },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    reviewRequests: { nodes: [] },
    reviews: { nodes: [] },
    ...patch,
  };
}

async function ui(t: TestContext, env: TestEnv, options: { env?: Record<string, string> } = {}): Promise<UiServer> {
  const server = await env.startUi(options);
  t.after(() => server.stop());
  return server;
}

interface Page {
  prs: Array<{ number: number; group: string; reviewing: boolean; verdict: string | null; fork: boolean }>;
  counts: Record<string, number>;
  kept: Array<{ repo: string; pr: number; path: string; reason: string }>;
}

async function page(server: UiServer): Promise<Page> {
  const read = await server.getJson('api/prs');
  assert.equal(read.status, 200, JSON.stringify(read.body));
  return read.body as Page;
}

function searches(env: TestEnv): StubCall[] {
  return env.ghCalls().filter((call) => call.argv.some((arg) => arg.startsWith('query=') && arg.includes('search(type: ISSUE')));
}

function orcaCalls(env: TestEnv, command: string, sub: string): StubCall[] {
  return env.logs('orca-ide').filter((call) => call.argv[0] === command && call.argv[1] === sub);
}

function walkthroughEvents(env: TestEnv): Array<Record<string, unknown>> {
  return env.events().filter((event) => String(event['type']).startsWith('walkthrough.'));
}

test('the PRs page lists every Outside PR across the Projects with one search, in its three groups', async (t) => {
  const { env } = setup(t);
  env.setOutsidePrs([
    pr(1, { updatedAt: '2026-12-09T00:00:00Z' }),
    pr(2, { reviews: { nodes: [{ state: 'APPROVED', body: '', submittedAt: '2026-12-09T00:00:00Z', viewerDidAuthor: true, commit: { oid: 'f'.repeat(40) } }] } }),
    pr(3, { isDraft: true }),
    pr(4, { updatedAt: '2026-12-11T00:00:00Z', reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'me' } }] } }),
  ]);
  const server = await ui(t, env);

  const read = await page(server);

  assert.deepEqual(read.prs.map((row) => [row.number, row.group]), [
    [4, 'needs-review'],
    [1, 'needs-review'],
    [2, 'waiting'],
    [3, 'drafts-and-bots'],
  ]);
  assert.deepEqual(read.counts, { 'needs-review': 2, waiting: 1, 'drafts-and-bots': 1 });
  const [search] = searches(env);
  assert.equal(searches(env).length, 1);
  assert.ok(search?.argv.includes('q=is:pr is:open archived:false -author:@me repo:acme/widgets'), JSON.stringify(search?.argv));
});

test('the nav count is served from the cache until a Refresh asks GitHub again', async (t) => {
  const { env } = setup(t);
  env.setOutsidePrs([pr(1)]);
  const server = await ui(t, env, { env: { CPH_GITHUB_CACHE_MS: '600000' } });

  await page(server);
  env.setOutsidePrs([pr(1), pr(2)]);
  assert.equal((await page(server)).counts['needs-review'], 1);
  assert.equal(searches(env).length, 1);

  const refreshed = await server.postJson('api/prs/refresh', {});
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.equal((refreshed.body as Page).counts['needs-review'], 2);
  assert.equal(searches(env).length, 2);
});

test('once a Walkthrough ends, the next page read asks GitHub again instead of serving the cached list', async (t) => {
  const fixture = setup(t);
  const { env } = fixture;
  env.setOutsidePrs([pr(1)]);
  const server = await ui(t, env, { env: { CPH_GITHUB_CACHE_MS: '600000' } });
  await page(server);
  await page(server);
  assert.equal(searches(env).length, 1, 'served from the cache');

  // A Walkthrough that started a minute ago ends now, after the cached read.
  walkthroughWorktree(fixture, 1, 'just-ended', { minutesAgo: 1 });
  env.setOutsidePrs([pr(1), pr(2)]);

  assert.equal((await page(server)).prs.length, 2);
  assert.equal(searches(env).length, 2);
  await page(server);
  assert.equal(searches(env).length, 2, 'and cached again after');
});

test('Review on a same-repo PR cuts the worktree from its fetched head, with setup, and opens /review-pr on the Planning Route', async (t) => {
  const { env, featureHead } = setup(t);
  env.setOutsidePrs([pr(7)]);
  const server = await ui(t, env);

  const launched = await server.postJson('api/prs/review', { repo: 'acme/widgets', pr: 7 });

  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  assert.deepEqual(launched.body, { repo: 'acme/widgets', pr: 7, route: PLANNING, prompt: '/review-pr 7' });
  const [create] = orcaCalls(env, 'worktree', 'create');
  assert.ok(create, 'a worktree was created');
  assert.match(create.argv[create.argv.indexOf('--name') + 1] ?? '', /^walkthrough-7-/);
  const flag = (name: string): string | undefined => create.argv[create.argv.indexOf(name) + 1];
  assert.equal(flag('--pr'), '7');
  assert.equal(flag('--base-branch'), 'origin/feature-7');
  assert.equal(flag('--setup'), 'run');
  assert.equal(git(env.worktree, 'rev-parse', 'refs/remotes/origin/feature-7'), featureHead, 'the PR branch was fetched');
  assert.deepEqual(orcaCalls(env, 'agent', 'launch').map((call) => call.argv), [
    ['agent', 'launch', '--agent', 'claude', '--worktree', `path:${env.worktree}`, '--surface', 'terminal', '--prompt', '/review-pr 7', '--focus'],
  ]);
  const [pending] = env.readPendingLaunches();
  assert.equal(pending?.['kind'], 'walkthrough');
  assert.equal(pending?.['pr'], 7);
  assert.equal(pending?.['head'], featureHead);
  assert.equal(pending?.['fork'], false);
  assert.deepEqual(pending?.['route'], PLANNING);
  assert.deepEqual(pending?.['project'], { repo: 'acme/widgets' });
});

test("Review on a fork PR cuts the worktree from the default branch and never runs setup on a stranger's code", async (t) => {
  const { env } = setup(t);
  // The search's head is older than what GitHub's refs/pull/9/head names now.
  env.setOutsidePrs([pr(9, { isCrossRepository: true, headRefName: 'main', headRefOid: 'e'.repeat(40) })]);
  git(env.worktree, 'push', '-q', 'origin', 'main:refs/pull/9/head');
  const forkHead = git(env.worktree, 'rev-parse', 'main');
  const server = await ui(t, env);

  const launched = await server.postJson('api/prs/review', { repo: 'acme/widgets', pr: 9 });

  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  const [create] = orcaCalls(env, 'worktree', 'create');
  assert.ok(create);
  assert.ok(!create.argv.includes('--base-branch'), JSON.stringify(create.argv));
  assert.equal(create.argv[create.argv.indexOf('--setup') + 1], 'skip');
  assert.equal(create.argv[create.argv.indexOf('--pr') + 1], '9');
  const [pending] = env.readPendingLaunches();
  assert.equal(pending?.['head'], forkHead, 'the head as the remote names it at launch');
  assert.equal(pending?.['fork'], true);
});

test('a second Review is refused while the first waits for its tab or runs, and the row shows Reviewing', async (t) => {
  const { env } = setup(t);
  env.setOutsidePrs([pr(7), pr(8)]);
  const server = await ui(t, env);
  assert.equal((await server.postJson('api/prs/review', { repo: 'acme/widgets', pr: 7 })).status, 200);

  const again = await server.postJson('api/prs/review', { repo: 'acme/widgets', pr: 7 });
  assert.equal(again.status, 400, JSON.stringify(again.body));
  assert.match(JSON.stringify(again.body), /already waiting for its tab/);
  for (const bad of [{ repo: 'acme/widgets', pr: 99 }, { repo: 'acme/other', pr: 7 }, { repo: 'acme/widgets', pr: 'x' }]) {
    assert.equal((await server.postJson('api/prs/review', bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal(orcaCalls(env, 'worktree', 'create').length, 1);
  assert.deepEqual((await page(server)).prs.map((row) => [row.number, row.reviewing]), [[7, true], [8, false]]);

  // A record left waiting too long is cleared, so Review can't stay stuck behind it.
  const [record] = env.readPendingLaunches();
  const [file] = readdirSync(env.pendingDir);
  writeFileSync(join(env.pendingDir, file!), JSON.stringify({ ...record, ts: ago(6) }));
  assert.equal((await page(server)).prs[0]?.reviewing, false);
  assert.equal((await server.postJson('api/prs/review', { repo: 'acme/widgets', pr: 7 })).status, 200);
  assert.equal(env.readPendingLaunches().length, 1);
});

test('the wrapper records a Walkthrough, which is never an Attempt, a Planning session or Ticket cost, and has its own Report line', async (t) => {
  const { env, featureHead } = setup(t);
  env.setOutsidePrs([pr(7)]);
  const server = await ui(t, env, { env: { CPH_GITHUB_CACHE_MS: '600000' } });
  await page(server);
  assert.equal((await server.postJson('api/prs/review', { repo: 'acme/widgets', pr: 7 })).status, 200);
  assert.equal((await page(server)).prs[0]?.reviewing, true);

  const result = await env.runWrapper({ args: ['--prefill', '/review-pr 7'], endMenuKeys: [] });

  assert.equal(result.code, 0, result.output);
  assert.doesNotMatch(result.output, /\[d\]one/);
  const events = walkthroughEvents(env);
  assert.deepEqual(events.map((event) => event['type']), ['walkthrough.started', 'walkthrough.ended', 'walkthrough.observed']);
  const [started, ended] = events;
  assert.equal(started?.['pr'], 7);
  assert.equal(started?.['head'], featureHead);
  assert.deepEqual(started?.['project'], { repo: 'acme/widgets' });
  assert.equal(started?.['worktree'], env.worktree);
  assert.deepEqual({ ...(started?.['route'] as object), harnessVersion: undefined }, { ...PLANNING, harnessVersion: undefined });
  assert.equal(typeof (started?.['prompt'] as { sha256?: unknown }).sha256, 'string');
  assert.ok('headroomAtStart' in (started ?? {}));
  assert.equal(ended?.['via'], 'exit');
  assert.equal(ended?.['exitCode'], 0);
  for (const prefix of ['session.', 'retro.', 'attempt.', 'review.']) {
    assert.deepEqual(env.events().filter((event) => String(event['type']).startsWith(prefix)), [], prefix);
  }
  assert.deepEqual(env.readPendingLaunches(), [], 'the Walkthrough consumed its record');

  // The review it may have posted shows at once: the next read asks GitHub again.
  env.setOutsidePrs([pr(7, { reviews: { nodes: [{ state: 'APPROVED', body: '', submittedAt: ago(0), viewerDidAuthor: true, commit: { oid: 'f'.repeat(40) } }] } })]);
  const after = await page(server);
  assert.deepEqual(after.prs.map((row) => [row.group, row.reviewing, row.verdict]), [['waiting', false, 'APPROVED']]);
  assert.equal(searches(env).length, 2);
  await page(server);
  assert.equal(searches(env).length, 2, 'and then serves the cache again');

  const report = (await server.getJson('api/report?days=7')).body as {
    walkthroughs: { sessions: number };
    planning: { sessions: number };
  };
  assert.equal(report.walkthroughs.sessions, 1);
  assert.equal(report.planning.sessions, 0);
});

test("a Walkthrough's usage is on the Walkthroughs line, never in Grades, Ticket or Map cost", async (t) => {
  const { env } = setup(t);
  const worktree = join(env.root, 'walkthrough-7');
  append(env, 'walkthrough.started', ago(60), {
    walkthrough: 'wlk_1',
    pr: 7,
    head: 'f'.repeat(40),
    project: { repo: 'acme/widgets' },
    issue: null,
    worktree,
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: 'claude-wlk-1', claudeConfigDir: env.claudeConfig },
    route: { ...PLANNING, harnessVersion: '2.1.328' },
    prompt: { sha256: 'a'.repeat(64) },
    headroomAtStart: null,
  });
  append(env, 'walkthrough.ended', ago(50), { walkthrough: 'wlk_1', via: 'exit', exitCode: 0 });
  new SessionFixture(env.claudeConfig, worktree, 'claude-wlk-1')
    .human(ago(59), '/review-pr 7')
    .assistant(ago(58), 'claude-opus-5-5', 'medium', { input: 100, output: 50 })
    .costState(1.25)
    .write();

  const collected = await env.runCli(['collect']);
  assert.equal(collected.code, 0, collected.output);
  assert.equal(walkthroughEvents(env).filter((event) => event['type'] === 'walkthrough.observed').length, 1);
  const json = await env.runCli(['report', '--json']);
  const body = JSON.parse(json.output) as {
    walkthroughs: { sessions: number; tokens: number; notionalCostUSD: number };
    planning: { sessions: number };
    retros: { sessions: number };
    tickets: unknown[];
    maps: unknown[];
  };
  assert.deepEqual([body.walkthroughs.sessions, body.walkthroughs.tokens, body.walkthroughs.notionalCostUSD], [1, 150, 1.25]);
  assert.equal(body.planning.sessions, 0);
  assert.equal(body.retros.sessions, 0);
  assert.deepEqual(body.tickets, []);
  assert.deepEqual(body.maps, []);
  const text = await env.runCli(['report']);
  assert.match(text.output, /\nWalkthroughs: 1 session · 150 tokens · ~7d quota - · ~\$1\.25 notional/);
  assert.doesNotMatch(json.output, /wlk_1/, 'nothing about it is graded or listed as an Attempt');
});

/** A Walkthrough worktree of `number`, recorded by a Walkthrough that started (and ended unless `open`) there. */
function walkthroughWorktree(
  fixture: Fixture,
  number: number,
  name: string,
  options: { open?: boolean; minutesAgo?: number; head?: string } = {},
): string {
  const { env } = fixture;
  const path = join(env.root, name);
  git(env.worktree, 'worktree', 'add', '-q', '-b', `wt-${name}`, path, options.head ?? 'origin/main');
  const id = `wlk_${name}`;
  append(env, 'walkthrough.started', ago(options.minutesAgo ?? 60), {
    walkthrough: id,
    pr: number,
    head: options.head ?? 'f'.repeat(40),
    project: { repo: 'acme/widgets' },
    issue: null,
    worktree: path,
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-x', sessionId: null, claudeConfigDir: null },
    route: { harness: 'none', model: 'x', effort: 'x', harnessVersion: null },
    prompt: { sha256: 'a'.repeat(64) },
    headroomAtStart: null,
  });
  if (options.open !== true) {
    append(env, 'walkthrough.ended', ago((options.minutesAgo ?? 60) - 1), { walkthrough: id, via: 'exit', exitCode: 0 });
  }
  return path;
}

function listWorktrees(fixture: Fixture, paths: string[]): void {
  fixture.env.setWorktrees([
    { id: `repo-1::${fixture.env.worktree}`, path: fixture.env.worktree, branch: 'refs/heads/main', isMainWorktree: true },
    ...paths.map((path) => ({ id: `repo-1::${path}`, path, branch: `refs/heads/wt-${path.split('/').at(-1)!}`, isMainWorktree: false })),
  ]);
}

function removedPaths(env: TestEnv): unknown[] {
  return env.events().filter((event) => event['type'] === 'worktree.removed').map((event) => event['path']);
}

test("starting a Walkthrough removes the PR's earlier clean worktrees, and keeps a dirty one with why", async (t) => {
  const fixture = setup(t);
  const { env } = fixture;
  const clean = walkthroughWorktree(fixture, 7, 'old-clean', { minutesAgo: 90 });
  const dirty = walkthroughWorktree(fixture, 7, 'old-dirty');
  writeFileSync(join(dirty, 'notes.txt'), 'my notes\n');
  const otherPr = walkthroughWorktree(fixture, 8, 'other-pr');
  const fresh = join(env.root, 'fresh');
  git(env.worktree, 'worktree', 'add', '-q', '-b', 'wt-fresh', fresh, 'origin/main');
  listWorktrees(fixture, [clean, dirty, otherPr, fresh]);
  env.setWorktree({ path: fresh });
  env.setOutsidePrs([pr(7)]);
  const server = await ui(t, env);

  assert.equal((await server.postJson('api/prs/review', { repo: 'acme/widgets', pr: 7 })).status, 200);

  assert.deepEqual(removedPaths(env), [clean]);
  assert.equal(existsSync(clean), false);
  assert.equal(git(env.worktree, 'branch', '--list', 'wt-old-clean'), '', 'its branch went too');
  assert.ok(existsSync(dirty) && existsSync(otherPr) && existsSync(fresh));
  const removed = env.events().find((event) => event['type'] === 'worktree.removed');
  assert.deepEqual([removed?.['pr'], removed?.['issue'], removed?.['trigger'], removed?.['forced']], [7, null, 'superseded', false]);
  assert.deepEqual((await page(server)).kept, [{ repo: 'acme/widgets', pr: 7, path: dirty, reason: 'uncommitted changes' }]);
});

test("a Refresh removes a merged or closed PR's clean worktree, and keeps a dirty, unmerged or open one with the reason", async (t) => {
  const fixture = setup(t);
  const { env } = fixture;
  const merged = walkthroughWorktree(fixture, 11, 'merged-clean');
  const closed = walkthroughWorktree(fixture, 12, 'closed-clean');
  const dirty = walkthroughWorktree(fixture, 13, 'merged-dirty');
  writeFileSync(join(dirty, 'notes.txt'), 'my notes\n');
  const unmerged = walkthroughWorktree(fixture, 14, 'merged-unmerged');
  git(unmerged, 'commit', '-q', '--allow-empty', '-m', 'a fix of my own');
  const running = walkthroughWorktree(fixture, 15, 'merged-running', { open: true });
  const stillOpen = walkthroughWorktree(fixture, 16, 'still-open');
  listWorktrees(fixture, [merged, closed, dirty, unmerged, running, stillOpen]);
  const state = (number: number, value: string) => ({ number, url: `https://github.com/acme/widgets/pull/${number}`, state: value, headRefOid: 'f'.repeat(40), commits: [] });
  env.setPrs([state(11, 'MERGED'), state(12, 'CLOSED'), state(13, 'MERGED'), state(14, 'MERGED'), state(15, 'MERGED'), state(16, 'OPEN')]);
  const server = await ui(t, env);

  const refreshed = await server.postJson('api/prs/refresh', {});

  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.deepEqual(removedPaths(env), [merged, closed]);
  assert.deepEqual(
    (refreshed.body as Page).kept.map((kept) => [kept.pr, kept.reason]),
    [
      [13, 'uncommitted changes'],
      [14, 'commits on neither the PR nor the default branch'],
      [15, 'a Walkthrough is still running here'],
    ],
  );
  assert.ok(existsSync(stillOpen));
  // A Refresh never ends an open Walkthrough.
  assert.deepEqual(walkthroughEvents(env).filter((event) => event['type'] === 'walkthrough.ended' && event['walkthrough'] === 'wlk_merged-running'), []);
  // Nothing changed, so a second Refresh writes nothing new.
  const before = env.events().length;
  await server.postJson('api/prs/refresh', {});
  assert.equal(env.events().length, before);

  // A board Refresh of the Project cleans up the same way.
  rmSync(join(dirty, 'notes.txt'));
  assert.equal((await server.postJson('api/board/refresh', { repo: 'acme/widgets' })).status, 200);
  assert.deepEqual(removedPaths(env), [merged, closed, dirty]);
});

test('Remove anyway ends the open Walkthrough there and forces the worktree out', async (t) => {
  const fixture = setup(t);
  const { env } = fixture;
  const running = walkthroughWorktree(fixture, 15, 'merged-running', { open: true });
  writeFileSync(join(running, 'notes.txt'), 'my notes\n');
  listWorktrees(fixture, [running]);
  env.setPrs([{ number: 15, url: 'https://github.com/acme/widgets/pull/15', state: 'MERGED', headRefOid: 'f'.repeat(40), commits: [] }]);
  const server = await ui(t, env);
  await server.postJson('api/prs/refresh', {});
  assert.deepEqual((await page(server)).kept.map((kept) => kept.path), [running]);

  assert.equal((await server.postJson('api/prs/worktree/remove', { repo: 'acme/widgets', path: join(env.root, 'nowhere') })).status, 400);
  const removed = await server.postJson('api/prs/worktree/remove', { repo: 'acme/widgets', path: running });

  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(existsSync(running), false);
  const ended = walkthroughEvents(env).filter((event) => event['type'] === 'walkthrough.ended');
  assert.deepEqual(ended.map((event) => [event['walkthrough'], event['via']]), [['wlk_merged-running', 'removed']]);
  const event = env.events().find((candidate) => candidate['type'] === 'worktree.removed');
  assert.deepEqual([event?.['pr'], event?.['forced'], event?.['branchDeleted']], [15, true, true]);
  assert.deepEqual((await page(server)).kept, []);
});

test("a Walkthrough worktree left on the PR's old head after a force-push is still removed, as the PR's work", async (t) => {
  const fixture = setup(t);
  const { env } = fixture;
  // Launched on feature-7's head, which is on neither the default branch nor the PR's head now.
  const forcePushed = walkthroughWorktree(fixture, 7, 'force-pushed', { head: fixture.featureHead });
  listWorktrees(fixture, [forcePushed]);
  env.setPrs([{ number: 7, url: 'https://github.com/acme/widgets/pull/7', state: 'MERGED', headRefOid: 'e'.repeat(40), commits: [] }]);
  const server = await ui(t, env);

  const refreshed = await server.postJson('api/prs/refresh', {});

  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.deepEqual(removedPaths(env), [forcePushed]);
  assert.deepEqual((refreshed.body as Page).kept, []);
});
