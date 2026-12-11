import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { DshSessionFixture } from './helpers/dsh-session.js';
import { createTestEnv, type TestEnv } from './helpers/harness.js';

const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };
const OPUS = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-opus-5-5', effort: 'high' };
const FLASH = { harness: 'dsh-tui', harnessVersion: '0.20.1', model: 'deepseek-flash', effort: 'high' };

const REVIEW_LINES = 'Opened the PR.\n\nReview result: fixed 0, judgement calls 0';
const TICKET = { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' };

/** The PR the Review opened on the Attempt's branch, as `gh` lists it. */
const OPENED_PR = {
  number: 61,
  url: 'https://github.com/acme/widgets/pull/61',
  state: 'OPEN',
  mergedAt: null,
  mergeCommit: null,
  commits: [],
};

let seq = 0;
function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_watch_${seq}`, ts, type, ...body });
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

function startReview(env: TestEnv, review: string, attempt: string, ts: string, route = OPUS): void {
  append(env, 'attempt.ended', ts, { attempt, via: 'review', reason: 'done', blame: null });
  append(env, 'review.started', ts, {
    review,
    attempt,
    ticket: TICKET,
    worktree: env.worktree,
    branch: 'issue-42',
    head: git(env, ['rev-parse', 'HEAD']),
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: 'rev-pinned', claudeConfigDir: env.claudeConfig },
    route,
    tier: route === FLASH ? 'flash-high' : 'opus-high',
    ladderVersion: 1,
    tags: [],
    override: false,
  });
}

function observedIds(env: TestEnv): string[] {
  return env
    .events()
    .flatMap((event) =>
      event['type'] === 'attempt.observed'
        ? [String(event['attempt'])]
        : event['type'] === 'review.observed'
          ? [String(event['review'])]
          : [],
    );
}

function attemptPr(env: TestEnv, attempt: string): unknown {
  return env
    .events()
    .filter((event) => event['type'] === 'attempt.observed' && event['attempt'] === attempt)
    .at(-1)?.['pr'];
}

test('cph collect --in-flight collects only in-flight Attempts and Reviews, and cleans up nothing', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  // An ended Attempt in another worktree, not Settled: a full sweep would collect it.
  start(env, 'att_ended', at(0), { worktree: `${env.worktree}-old`, ticket: { ...TICKET, issue: 41, key: 'acme/widgets#41' } });
  append(env, 'attempt.ended', at(5), { attempt: 'att_ended', via: 'menu', reason: 'done', blame: null });
  start(env, 'att_open', at(10));
  new SessionFixture(env.claudeConfig, env.worktree, 'pinned').skill(at(11), 'implement', '42').write();

  const result = await env.runCli(['collect', '--in-flight']);
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(observedIds(env), ['att_open']);
  assert.equal(env.events().filter((event) => String(event['type']).startsWith('worktree.')).length, 0);
});

test('a Review whose transcript links its PR gets its Attempt collected, so the Ticket reaches PR open', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  start(env, 'att_1', at(0));
  startReview(env, 'rev_1', 'att_1', at(30));
  env.setPrs([OPENED_PR]);
  new SessionFixture(env.claudeConfig, env.worktree, 'rev-pinned')
    .skill(at(31), 'review', '42')
    .prLink(at(40), 61, OPENED_PR.url, 'acme/widgets')
    .write();

  const result = await env.runCli(['collect', '--in-flight']);
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(new Set(observedIds(env)), new Set(['rev_1', 'att_1']));
  assert.equal((attemptPr(env, 'att_1') as { state: string }).state, 'open');
});

test('on dsh, which has no pr-link record, the Review result lines get the Attempt collected', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const dshLaunch = { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: null, claudeConfigDir: null };
  start(env, 'att_1', at(0), { route: FLASH, tier: 'flash-high', launch: dshLaunch });
  startReview(env, 'rev_1', 'att_1', at(30), FLASH);
  env.setPrs([OPENED_PR]);
  const review = new DshSessionFixture(env.dshHome, env.worktree).command(at(31), 'review').human(at(31), '/review 42');
  review.write();

  assert.equal((await env.runCli(['collect', '--in-flight'])).code, 0);
  assert.deepEqual(observedIds(env), ['rev_1'], 'no PR shown yet, so the Attempt waits');

  review.assistant(at(40), { output: 5 }, { text: REVIEW_LINES }).write();
  assert.equal((await env.runCli(['collect', '--in-flight'])).code, 0);
  assert.equal((attemptPr(env, 'att_1') as { state: string }).state, 'open');
});

test('one in-flight Attempt that fails to collect is logged and skipped, and the rest are still collected', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const broken = `${env.worktree}-broken`;
  start(env, 'att_broken', at(0), { worktree: broken, ticket: { ...TICKET, issue: 41, key: 'acme/widgets#41' } });
  start(env, 'att_ok', at(1));
  // A subagent "file" that is a directory can't be read.
  const session = new SessionFixture(env.claudeConfig, broken, 'broken-session').skill(at(2), 'implement', '41');
  const path = session.write();
  mkdirSync(join(path.slice(0, -'.jsonl'.length), 'subagents', 'agent-x.jsonl'), { recursive: true });
  new SessionFixture(env.claudeConfig, env.worktree, 'pinned').skill(at(3), 'implement', '42').write();

  const result = await env.runCli(['collect', '--in-flight']);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /att_broken/);
  assert.deepEqual(observedIds(env), ['att_ok']);
});

test('with cph ui running, a Review that opens its PR moves the Ticket to PR open with no Refresh', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setIssues([
    {
      number: 42,
      title: 'Build the widget',
      url: 'https://github.com/acme/widgets/issues/42',
      labels: [{ name: 'ready-for-agent' }],
      blockedBy: { nodes: [], totalCount: 0 },
    },
  ]);
  start(env, 'att_1', at(0));
  startReview(env, 'rev_1', 'att_1', at(30));

  const ui = await env.startUi({ env: { CPH_UI_WATCH_MS: '300' } });
  t.after(() => ui.stop());
  const stage = async (): Promise<string> =>
    ((await ui.getJson('api/board?repo=acme/widgets')).body as { tickets: Array<{ stage: string }> }).tickets[0]!.stage;
  assert.equal(await stage(), 'in-review');

  env.setPrs([OPENED_PR]);
  new SessionFixture(env.claudeConfig, env.worktree, 'rev-pinned')
    .skill(at(31), 'review', '42')
    .prLink(at(40), 61, OPENED_PR.url, 'acme/widgets')
    .write();

  const deadline = Date.now() + 10_000;
  while ((await stage()) !== 'pr-open') {
    assert.ok(Date.now() < deadline, 'the watcher never collected the Attempt');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(env.events().filter((event) => event['type'] === 'review.ended'), [], 'the Review is left in flight');
});
