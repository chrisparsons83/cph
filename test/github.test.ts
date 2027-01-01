import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { githubCacheMs } from '../src/github-cache.js';
import { SessionFixture } from './helpers/claude-transcript.js';
import { createTestEnv, type StubCall, type TestEnv, type UiServer } from './helpers/harness.js';

const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };
const TICKET = { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' };
const PR_URL = 'https://github.com/acme/widgets/pull/61';
const OPENED_PR = { number: 61, url: PR_URL, state: 'OPEN', mergedAt: null, mergeCommit: null, commits: [] };
const CACHED = { CPH_GITHUB_CACHE_MS: '600000' };

let seq = 0;
function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_gh_${seq}`, ts, type, ...body });
}

const T0 = Date.now() - 60 * 60 * 1000;
function at(minutes: number): string {
  return new Date(T0 + minutes * 60 * 1000).toISOString();
}

function git(env: TestEnv, args: string[]): string {
  return execFileSync('git', args, { cwd: env.worktree, encoding: 'utf8' }).trim();
}

function start(env: TestEnv, attempt: string, ts: string, patch: Record<string, unknown> = {}): void {
  append(env, 'attempt.started', ts, {
    attempt,
    ticket: TICKET,
    phase: 'build',
    worktree: env.worktree,
    branch: 'issue-42',
    base: { branch: 'main', sha: git(env, ['rev-parse', 'HEAD']) },
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: 'pinned', claudeConfigDir: env.claudeConfig },
    route: SONNET,
    tier: 'sonnet-high',
    ladderVersion: 1,
    tags: [],
    prevAttempt: null,
    escalation: null,
    ...patch,
  });
}

function widgetIssue(number: number, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: `Issue ${number}`,
    url: `https://github.com/acme/widgets/issues/${number}`,
    labels: [{ name: 'ready-for-agent' }],
    blockedBy: { nodes: [], totalCount: 0 },
    parent: null,
    bodyHTML: '<p>Body</p>',
    ...patch,
  };
}

function setup(t: TestContext): TestEnv {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setIssues([widgetIssue(42), widgetIssue(43)]);
  // What the stub answers a single issue's content read with.
  env.setClosedIssues([widgetIssue(42, { state: 'OPEN' }), widgetIssue(43, { state: 'OPEN' })]);
  return env;
}

async function started(env: TestEnv, t: TestContext, extra: Record<string, string> = {}): Promise<UiServer> {
  const ui = await env.startUi({ env: extra });
  t.after(() => ui.stop());
  return ui;
}

const board = (ui: UiServer) => ui.getJson('api/board?repo=acme/widgets');
const content = (ui: UiServer) => ui.getJson('api/ticket/issue?repo=acme/widgets&issue=42');
/** A read of PRs for collecting, not the board's PR readiness. */
const isPrRead = (call: StubCall): boolean =>
  (call.argv[0] === 'pr' && call.argv[1] === 'view') ||
  (call.argv[0] === 'api' && call.argv.some((arg) => arg.includes('pullRequest(number') && !arg.includes('mergeStateStatus')));
const issueLists = (env: TestEnv): number => env.ghCalls().filter((call) => call.argv[0] === 'issue' && call.argv[1] === 'list').length;
const contentReads = (env: TestEnv): number =>
  env.ghCalls().filter((call) => call.argv.some((arg) => arg.includes('bodyHTML'))).length;

// The gateway.

/**
 * `gh` as a command anywhere: handed straight to a spawn or command helper, or held as a quoted
 * `'gh'` value (an argument, an assignment, an array entry) to be handed to one later.
 */
const SPAWNS_GH =
  /\b(?:spawn|spawnSync|spawnInherited|exec|execSync|execFile|execFileSync|runCommand|tryRunCommand|captureCommand)\(\s*['"`]gh['"`]|(?:[=(,[:]\s*)['"]gh['"]/;

test('no module outside the gateway spawns gh', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const offenders: string[] = [];
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) {
        walk(path);
      } else if (name.endsWith('.ts') && name !== 'gh.ts' && SPAWNS_GH.test(readFileSync(path, 'utf8'))) {
        offenders.push(name);
      }
    }
  };
  walk(src);
  assert.deepEqual(offenders, []);
});

test('CPH_GITHUB_CACHE_MS reads like CPH_UI_WATCH_MS: 0 turns the cache off, unset or invalid means 300000', () => {
  assert.equal(githubCacheMs({}), 300_000);
  assert.equal(githubCacheMs({ CPH_GITHUB_CACHE_MS: '' }), 300_000);
  assert.equal(githubCacheMs({ CPH_GITHUB_CACHE_MS: 'soon' }), 300_000);
  assert.equal(githubCacheMs({ CPH_GITHUB_CACHE_MS: '-5' }), 300_000);
  assert.equal(githubCacheMs({ CPH_GITHUB_CACHE_MS: '0' }), 0);
  assert.equal(githubCacheMs({ CPH_GITHUB_CACHE_MS: '1500' }), 1500);
});

// The watcher.

test('a watcher pass over an Attempt whose transcript shows no PR makes no gh call', async (t) => {
  const env = setup(t);
  start(env, 'att_1', at(0));
  new SessionFixture(env.claudeConfig, env.worktree, 'pinned').skill(at(1), 'implement', '42').write();

  const result = await env.runCli(['collect', '--in-flight']);

  assert.equal(result.code, 0, result.output);
  assert.equal(env.events().filter((event) => event['type'] === 'attempt.observed').length, 1);
  assert.deepEqual(env.ghCalls(), []);
});

test('a new pr-link costs one gh pr view, and no later pass asks again', async (t) => {
  const env = setup(t);
  start(env, 'att_1', at(0));
  env.setPrs([OPENED_PR]);
  new SessionFixture(env.claudeConfig, env.worktree, 'pinned')
    .skill(at(1), 'implement', '42')
    .prLink(at(5), 61, PR_URL, 'acme/widgets')
    .write();

  assert.equal((await env.runCli(['collect', '--in-flight'])).code, 0);
  assert.deepEqual(
    env.ghCalls().map((call) => call.argv.slice(0, 3)),
    [['pr', 'view', '61']],
  );

  assert.equal((await env.runCli(['collect', '--in-flight'])).code, 0);
  assert.equal(env.ghCalls().length, 1, 'the snapshot carries the PR now');
  const snapshot = env.events().findLast((event) => event['type'] === 'attempt.observed');
  assert.equal((snapshot?.['pr'] as { state: string }).state, 'open');
});

// The page's cache.

test('two board reads inside the cache window call GitHub only the first time', async (t) => {
  const env = setup(t);
  const ui = await started(env, t, CACHED);

  assert.equal((await board(ui)).status, 200);
  const first = env.ghCalls().length;
  assert.ok(first > 0);

  // The store moves, as the watcher's snapshots move it.
  start(env, 'att_1', at(0));
  const again = await board(ui);

  assert.equal(again.status, 200);
  assert.equal(env.ghCalls().length, first);
});

test('with CPH_GITHUB_CACHE_MS=0 every board read asks GitHub', async (t) => {
  const env = setup(t);
  const ui = await started(env, t, { CPH_GITHUB_CACHE_MS: '0' });

  await board(ui);
  await board(ui);

  assert.equal(issueLists(env), 2);
});

test('a Refresh rereads GitHub even when the cache is fresh', async (t) => {
  const env = setup(t);
  const ui = await started(env, t, CACHED);
  await board(ui);
  assert.equal(issueLists(env), 1);

  const refreshed = await ui.postJson('api/board/refresh', { repo: 'acme/widgets' });

  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.equal(issueLists(env), 2);
  await board(ui);
  assert.equal(issueLists(env), 2, 'the Refresh refilled the cache');
});

test('writing a Score drops that Ticket\'s issue content and the Project\'s issue list', async (t) => {
  const env = setup(t);
  const ui = await started(env, t, CACHED);
  await board(ui);
  await content(ui);
  await content(ui);
  assert.equal(issueLists(env), 1);
  assert.equal(contentReads(env), 1);

  const scored = await ui.postJson('api/score', { repo: 'acme/widgets', issue: 42, size: 'M', verifiable: true });
  assert.equal(scored.status, 200, JSON.stringify(scored.body));

  await board(ui);
  await content(ui);
  assert.equal(issueLists(env), 2);
  assert.equal(contentReads(env), 2);
});

test('scoring one Ticket leaves another Ticket\'s issue content cached', async (t) => {
  const env = setup(t);
  const ui = await started(env, t, CACHED);
  await ui.getJson('api/ticket/issue?repo=acme/widgets&issue=43');
  assert.equal(contentReads(env), 1);

  await ui.postJson('api/score', { repo: 'acme/widgets', issue: 42, size: 'S', verifiable: false });
  await ui.getJson('api/ticket/issue?repo=acme/widgets&issue=43');

  assert.equal(contentReads(env), 1);
});

test('a New idea drops the Project\'s issue list', async (t) => {
  const env = setup(t);
  const ui = await started(env, t, CACHED);
  await board(ui);

  const created = await ui.postJson('api/idea', { repo: 'acme/widgets', title: 'Something new' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  await board(ui);

  assert.equal(issueLists(env), 2);
});

// A Refresh's PRs.

test('a Refresh over several Attempts with known PR numbers makes one PR-reading call', async (t) => {
  const env = setup(t);
  const prs = [7, 8, 9].map((number) => ({ ...OPENED_PR, number, url: `https://github.com/acme/widgets/pull/${number}` }));
  env.setPrs(prs);
  for (const [index, pr] of prs.entries()) {
    const attempt = `att_${pr.number}`;
    const worktree = `${env.worktree}-${index}`;
    start(env, attempt, at(index), { worktree, ticket: { ...TICKET, issue: 50 + index, key: `acme/widgets#${50 + index}` } });
    append(env, 'attempt.observed', at(index + 10), {
      attempt,
      transcripts: [],
      followUpTurns: 0,
      commits: { harness: [], hand: [], uncertain: false },
      pr: { url: pr.url, number: pr.number, state: 'open', mergedAt: null, mergeSha: null },
    });
  }

  const result = await env.runCli(['collect']);

  assert.equal(result.code, 0, result.output);
  const reads = env.ghCalls().filter(isPrRead);
  assert.equal(reads.length, 1, JSON.stringify(env.ghCalls().map((call) => call.argv.slice(0, 3))));
  assert.ok(reads[0]!.argv.some((arg) => ['7', '8', '9'].every((number) => arg.includes(`pullRequest(number: ${number})`))));
});

test('the page\'s Refresh reads every known PR in one call, the worktree cleanup included', async (t) => {
  const env = setup(t);
  const prs = [7, 8, 9].map((number) => ({ ...OPENED_PR, number, url: `https://github.com/acme/widgets/pull/${number}` }));
  env.setPrs(prs);
  for (const [index, pr] of prs.entries()) {
    const attempt = `att_${pr.number}`;
    start(env, attempt, at(index), { worktree: `${env.worktree}-${index}`, ticket: { ...TICKET, issue: 50 + index, key: `acme/widgets#${50 + index}` } });
    append(env, 'attempt.observed', at(index + 10), {
      attempt,
      transcripts: [],
      followUpTurns: 0,
      commits: { harness: [], hand: [], uncertain: false },
      pr: { url: pr.url, number: pr.number, state: 'open', mergedAt: null, mergeSha: null },
    });
  }
  const ui = await started(env, t);

  const refreshed = await ui.postJson('api/board/refresh', { repo: 'acme/widgets' });

  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  const reads = env.ghCalls().filter(isPrRead);
  assert.equal(reads.length, 1, JSON.stringify(env.ghCalls().map((call) => call.argv.slice(0, 3))));
});

// The rate limit.

test('after a rate limit nothing calls gh until the reset, reads answer from the cache and a write names the time', async (t) => {
  const env = setup(t);
  const reset = new Date(Date.now() + 30 * 60 * 1000);
  const ui = await started(env, t, CACHED);
  assert.equal((await board(ui)).status, 200);

  env.setRateLimit({ limit: 5000, remaining: 0, resetAt: reset.toISOString() });
  env.setGhRateLimited('GraphQL: API rate limit already exceeded for user ID 1. (HTTP 403)');
  const scored = await ui.postJson('api/score', { repo: 'acme/widgets', issue: 42, size: 'M', verifiable: true });

  assert.equal(scored.status, 502);
  assert.match((scored.body as { error: string }).error, /^GitHub rate limit, back at \d\d:\d\d$/);
  assert.equal(env.githubState()?.['blockedUntil'], reset.toISOString());

  const calls = env.ghCalls().length;
  // The Score dropped the open-issue list, but a stale list beats none while GitHub is left alone.
  const read = await board(ui);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal((await ui.postJson('api/score', { repo: 'acme/widgets', issue: 42, size: 'L', verifiable: true })).status, 502);
  // The watcher child's pass makes no call either.
  start(env, 'att_1', at(0));
  env.setPrs([OPENED_PR]);
  new SessionFixture(env.claudeConfig, env.worktree, 'pinned').prLink(at(5), 61, PR_URL, 'acme/widgets').write();
  assert.equal((await env.runCli(['collect', '--in-flight'])).code, 0);

  assert.equal(env.ghCalls().length, calls);
  const status = (await ui.getJson('api/github')).body as { blockedUntil: string | null };
  assert.equal(status.blockedUntil, reset.toISOString());
});

test('a secondary limit with no reset time waits a short while', async (t) => {
  const env = setup(t);
  const ui = await started(env, t);
  env.setGhRateLimited('HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.');

  const scored = await ui.postJson('api/score', { repo: 'acme/widgets', issue: 42, size: 'M', verifiable: true });

  assert.equal(scored.status, 502);
  assert.match((scored.body as { error: string }).error, /GitHub rate limit, back at/);
  const until = Date.parse(String(env.githubState()?.['blockedUntil']));
  assert.ok(until > Date.now() && until <= Date.now() + 5 * 60 * 1000, String(until - Date.now()));
});

test('with no cached read, a board read during a rate limit fails with the time it is back', async (t) => {
  const env = setup(t);
  const ui = await started(env, t);
  env.setGhRateLimited('GraphQL: API rate limit already exceeded for user ID 1.');
  await board(ui);

  const read = await board(ui);

  assert.equal(read.status, 502);
  assert.match((read.body as { error: string }).error, /GitHub rate limit, back at \d\d:\d\d/);
});

// The meter.

test('the header\'s numbers are cph\'s calls this hour and GitHub\'s remaining over its limit', async (t) => {
  const env = setup(t);
  const ui = await started(env, t);
  await board(ui);

  const { status, body } = await ui.getJson('api/github');

  assert.equal(status, 200);
  const meter = body as { calls: number; remaining: number; limit: number; resetAt: string; blockedUntil: string | null };
  assert.equal(meter.remaining, 4321);
  assert.equal(meter.limit, 5000);
  assert.ok(Date.parse(meter.resetAt) > Date.now());
  assert.equal(meter.blockedUntil, null);
  // Every call, the free budget read included, is counted.
  assert.equal(meter.calls, env.logs('gh').length);
  assert.ok(meter.calls > 1);
});

test('GitHub\'s budget is read at most once a minute', async (t) => {
  const env = setup(t);
  const ui = await started(env, t);

  await ui.getJson('api/github');
  await ui.getJson('api/github');
  await ui.getJson('api/github');

  assert.equal(env.logs('gh').length, 1);
});

test('a budget read that fails is not tried again inside the minute', async (t) => {
  const env = setup(t);
  env.setRateLimit('fails');
  const ui = await started(env, t);

  await ui.getJson('api/github');
  await ui.getJson('api/github');
  await ui.getJson('api/github');

  assert.equal(env.logs('gh').length, 1);
});

test('the call counter is shared between cph ui and its watcher child', async (t) => {
  const env = setup(t);
  start(env, 'att_1', at(0));
  env.setPrs([OPENED_PR]);
  new SessionFixture(env.claudeConfig, env.worktree, 'pinned')
    .skill(at(1), 'implement', '42')
    .prLink(at(5), 61, PR_URL, 'acme/widgets')
    .write();
  const ui = await started(env, t, { CPH_UI_WATCH_MS: '200' });
  await board(ui);

  const deadline = Date.now() + 10_000;
  while (!env.ghCalls().some(isPrRead)) {
    assert.ok(Date.now() < deadline, 'the watcher never asked about the PR');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const meter = (await ui.getJson('api/github')).body as { calls: number };

  assert.equal(meter.calls, env.logs('gh').length);
  assert.ok(env.ghCalls().some((call) => call.argv[0] === 'issue'), 'the page read the issues');
  assert.ok(env.ghCalls().some(isPrRead), 'the watcher read the PR');
});
