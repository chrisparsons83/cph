import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { createTestEnv, stubRuns, type TestEnv, type UiServer } from './helpers/harness.js';

const MESSAGE = 'cph: your Harness stopped and this conversation was reopened. Continue where you left off.';
const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };
const DONE_LINE = 'Committed the widget.\n\nImplement result: committed';
const REVIEW_LINES = 'Defects fixed: 0\nJudgement calls applied: 0\nReview result: fixed 1, judgement calls 0';
const TICKET = { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' };

const T0 = Date.now() - 60 * 60 * 1000;
function at(minutes: number): string {
  return new Date(T0 + minutes * 60 * 1000).toISOString();
}

let seq = 0;
function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_ures_${seq}`, ts, type, ...body });
}

function started(env: TestEnv, sessionId: string): Record<string, unknown> {
  return {
    ticket: TICKET,
    worktree: env.worktree,
    branch: 'issue-42',
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId, claudeConfigDir: env.claudeConfig },
    route: SONNET,
    tier: 'sonnet-high',
    ladderVersion: 1,
    tags: [],
  };
}

function startAttempt(env: TestEnv, patch: Record<string, unknown> = {}): void {
  append(env, 'attempt.started', at(0), {
    attempt: 'att_1',
    kind: 'implement',
    base: { branch: 'main', sha: env.mainSha },
    ...started(env, 'att-conv'),
    ...patch,
  });
}

function endAttempt(env: TestEnv, via: string, reason: string | null): void {
  append(env, 'attempt.ended', at(10), { attempt: 'att_1', via, reason, blame: null });
}

function startReview(env: TestEnv): void {
  append(env, 'review.started', at(20), { review: 'rev_1', attempt: 'att_1', head: env.mainSha, override: false, ...started(env, 'rev-conv') });
}

function endReview(env: TestEnv): void {
  append(env, 'review.ended', at(30), { review: 'rev_1', via: 'exit', exitCode: 1 });
}

function saveConversation(env: TestEnv, id: string, minute: number, says = 'working'): void {
  new SessionFixture(env.claudeConfig, env.worktree, id).skill(at(minute), 'implement', '42').said(at(minute + 1), says).write();
}

function setup(t: TestContext): TestEnv {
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
  return env;
}

async function openUi(t: TestContext, env: TestEnv, extra: Record<string, string> = {}): Promise<UiServer> {
  // Not from the worktree, which one test removes.
  const ui = await env.startUi({ cwd: env.root, env: { CPH_UI_WATCH_MS: '0', ...extra } });
  t.after(() => ui.stop());
  return ui;
}

interface State {
  resume: { available: boolean; reason: string | null };
  interrupted: boolean;
}
interface Shown {
  stage: string;
  attempt: State;
  review: State | null;
}

/** What the card says, once the Ticket detail page has been found to say the same. */
async function shown(ui: UiServer): Promise<Shown> {
  const board = (await ui.getJson('api/board?repo=acme/widgets')).body as { tickets: Array<{ stage: string; attempt: State; review: State & { id: string | null } }> };
  const detail = (await ui.getJson('api/ticket?repo=acme/widgets&issue=42')).body as { attempts: Array<State & { reviewRun: State | null }> };
  const card = board.tickets[0]!;
  const pick = (state: State): State => ({ resume: state.resume, interrupted: state.interrupted });
  const row = detail.attempts.at(-1)!;
  const read = { stage: card.stage, attempt: pick(card.attempt), review: card.review.id === null ? null : pick(card.review) };
  assert.deepEqual({ attempt: pick(row), review: row.reviewRun === null ? null : pick(row.reviewRun) }, { attempt: read.attempt, review: read.review });
  return read;
}

const OFFERED = { available: true, reason: null };

/** A process that looks like a Harness at work in the worktree. */
async function runHarnessIn(t: TestContext, env: TestEnv): Promise<ChildProcess> {
  const script = join(env.root, 'claude');
  writeFileSync(script, '#!/usr/bin/env node\nprocess.stdout.write("up");setInterval(() => {}, 1000);\n');
  chmodSync(script, 0o755);
  const child = spawn(process.execPath, [script], { cwd: env.worktree, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve) => child.stdout!.once('data', resolve));
  return child;
}

test('an in-flight Attempt whose Harness is gone is Interrupted and can be resumed, with or without process details', async (t) => {
  const gone = { pid: 1, startTicks: '1', bootId: 'another-boot' };
  for (const patch of [{}, { process: gone }]) {
    const env = setup(t);
    startAttempt(env, patch);
    const ui = await openUi(t, env);
    const read = await shown(ui);
    assert.equal(read.stage, 'implementing');
    assert.deepEqual(read.attempt, { resume: OFFERED, interrupted: true });
  }
});

test('a Harness still at work in the worktree keeps its Attempt from being Interrupted or resumed, and moves the revision when it goes', async (t) => {
  const env = setup(t);
  startAttempt(env);
  saveConversation(env, 'att-conv', 1);
  const harness = await runHarnessIn(t, env);
  const ui = await openUi(t, env);
  const revision = async (): Promise<unknown> => ((await ui.getJson('api/changes')).body as { revision: string }).revision;

  const { attempt } = await shown(ui);
  assert.equal(attempt.interrupted, false);
  assert.equal(attempt.resume.available, false);
  const refused = await ui.postJson('api/resume', { family: 'attempt', id: 'att_1' });
  assert.equal(refused.status, 400);
  assert.match(JSON.stringify(refused.body), /may still be running/);
  const before = await revision();

  const exited = new Promise((resolve) => harness.once('exit', resolve));
  harness.kill('SIGKILL');
  await exited;
  assert.deepEqual((await shown(ui)).attempt, { resume: OFFERED, interrupted: true });
  assert.notEqual(await revision(), before);
});

test('Resume is offered in each state it applies to and in none of those ruled out', async (t) => {
  const pr = (state: string) => (env: TestEnv) =>
    append(env, 'attempt.observed', at(40), { attempt: 'att_1', pr: { number: 7, state, url: 'https://github.com/acme/widgets/pull/7', mergedAt: state === 'merged' ? at(39) : null } });
  const nothing = { available: false };
  const cases: Array<[string, Array<(env: TestEnv) => void>, { stage: string; attempt: object; review?: object }]> = [
    ['closed tab', [(env) => endAttempt(env, 'sighup', null)], { stage: 'in-review', attempt: OFFERED }],
    ['done', [(env) => endAttempt(env, 'menu', 'done')], { stage: 'in-review', attempt: nothing }],
    ['escalated', [(env) => endAttempt(env, 'menu', 'escalated')], { stage: 'ready', attempt: nothing }],
    ['abandoned', [(env) => endAttempt(env, 'menu', 'abandoned')], { stage: 'ready', attempt: nothing }],
    ['closed tab, then marked done', [(env) => endAttempt(env, 'sighup', null), (env) => append(env, 'attempt.annotated', at(11), { attempt: 'att_1', endReason: 'done' })], { stage: 'in-review', attempt: nothing }],
    ['Review Interrupted', [(env) => endAttempt(env, 'review', 'done'), startReview], { stage: 'in-review', attempt: nothing, review: OFFERED }],
    ['Review ended, no PR', [(env) => endAttempt(env, 'review', 'done'), startReview, endReview], { stage: 'in-review', attempt: nothing, review: OFFERED }],
    ['Review ended, PR open', [(env) => endAttempt(env, 'review', 'done'), startReview, endReview, pr('open')], { stage: 'pr-open', attempt: nothing, review: OFFERED }],
    ['Review ended, PR merged', [(env) => endAttempt(env, 'review', 'done'), startReview, endReview, pr('merged')], { stage: 'merged', attempt: nothing, review: nothing }],
    ['Review ended, later work started', [(env) => endAttempt(env, 'review', 'done'), startReview, endReview, (env) => append(env, 'session.started', at(35), { session: 'ses_1', kind: 'triage', project: { repo: 'acme/widgets' }, issue: null, ...started(env, 'x') })], { stage: 'in-review', attempt: nothing, review: nothing }],
    ['worktree gone', [(env) => endAttempt(env, 'sighup', null), (env) => rmSync(env.worktree, { recursive: true })], { stage: 'in-review', attempt: nothing }],
  ];
  await Promise.all(
    cases.map(async ([name, steps, expected]) => {
      const env = setup(t);
      startAttempt(env);
      const ui = await openUi(t, env);
      for (const step of steps) step(env);
      const read = await shown(ui);
      assert.equal(read.stage, expected.stage, name);
      assert.partialDeepStrictEqual(read.attempt.resume, expected.attempt, name);
      if (expected.review !== undefined) assert.partialDeepStrictEqual(read.review?.resume, expected.review, name);
      if (!read.attempt.resume.available) assert.notEqual(read.attempt.resume.reason, null, name);
    }),
  );
});

function resumeLaunches(env: TestEnv): string[][] {
  return env.logs('orca-ide').map((call) => call.argv).filter((argv) => argv[0] === 'agent' && argv[1] === 'launch');
}

test('Resume from the page opens a tab in the worktree, and the wrapper carries the same Attempt on', async (t) => {
  const env = setup(t);
  startAttempt(env);
  endAttempt(env, 'sighup', null);
  saveConversation(env, 'att-conv', 1);
  const ui = await openUi(t, env);

  assert.equal((await ui.postJson('api/resume', { family: 'attempt', id: 'att_1' })).status, 200);
  assert.deepEqual(resumeLaunches(env), [
    ['agent', 'launch', '--agent', 'claude', '--worktree', `path:${env.worktree}`, '--surface', 'terminal', '--prompt', MESSAGE, '--focus'],
  ]);
  const second = await ui.postJson('api/resume', { family: 'attempt', id: 'att_1' });
  assert.equal(second.status, 400);
  assert.match(JSON.stringify(second.body), /already waiting for its tab/);

  const run = await env.runWrapper({ args: ['--dangerously-skip-permissions', MESSAGE], env: stubRuns({}) });
  assert.equal(run.code, 0, run.output);
  const launched = env.logs('claude').map((call) => call.argv).filter((argv) => !argv.includes('--version'));
  assert.deepEqual(launched, [['--model', SONNET.model, '--effort', 'high', '--resume', 'att-conv', MESSAGE, '--dangerously-skip-permissions']]);
  assert.deepEqual(env.readPendingLaunches(), []);
  const events = env.events();
  assert.equal(events.filter((event) => event['type'] === 'attempt.started').length, 1);
  assert.deepEqual(events.filter((event) => event['type'] === 'attempt.resumed').map((event) => [event['attempt'], event['trigger']]), [['att_1', 'asked']]);
  assert.equal((await shown(ui)).attempt.resume.available, false, 'marked done at the end menu');
});

test('resuming an ended Review puts it back in flight, leaves its Attempt ended, and records its Review result', async (t) => {
  const env = setup(t);
  startAttempt(env);
  endAttempt(env, 'review', 'done');
  startReview(env);
  endReview(env);
  saveConversation(env, 'rev-conv', 21);
  const ui = await openUi(t, env);
  assert.equal((await ui.postJson('api/resume', { family: 'review', id: 'rev_1' })).status, 200);

  const release = join(env.root, 'release');
  const session = env.startWrapper({ env: stubRuns({ says: REVIEW_LINES, waitFor: release }) });
  await session.waitFor(/waiting/);
  const board = (await ui.getJson('api/board?repo=acme/widgets')).body as { tickets: Array<{ review: { open: boolean; interrupted: boolean }; attempt: { inFlight: boolean } }> };
  assert.equal(board.tickets[0]?.review.open, true);
  assert.equal(board.tickets[0]?.review.interrupted, false, 'its wrapper is running');
  assert.equal(board.tickets[0]?.attempt.inFlight, false);
  writeFileSync(release, '');
  await session.exited;

  assert.equal((await env.runCli(['collect'])).code, 0);
  const observed = env.events().filter((event) => event['type'] === 'review.observed').at(-1);
  assert.equal(observed?.['review'], 'rev_1');
  assert.deepEqual(observed?.['reviewResult'], { fixed: 1, judgementCalls: 0, applied: 0, defects: 0 });
  assert.equal(env.events().filter((event) => event['type'] === 'review.started').length, 1);
});

test('Finished work is reopened with no message', async (t) => {
  const env = setup(t);
  startAttempt(env);
  endAttempt(env, 'sighup', null);
  // The branch holds a commit past its base, so the result line stands.
  saveConversation(env, 'att-conv', 1, DONE_LINE);
  const ui = await openUi(t, env);
  assert.equal((await ui.postJson('api/resume', { family: 'attempt', id: 'att_1' })).status, 200);
  assert.ok(!resumeLaunches(env)[0]?.includes('--prompt'));
  await env.runWrapper({ env: stubRuns({ saves: false }) });
  const launched = env.logs('claude').map((call) => call.argv).filter((argv) => !argv.includes('--version'));
  assert.deepEqual(launched, [['--model', SONNET.model, '--effort', 'high', '--resume', 'att-conv']]);
});

test('Resume is refused when no conversation was saved, and when it can no longer happen by the time its tab opens', async (t) => {
  const env = setup(t);
  startAttempt(env);
  const ui = await openUi(t, env);
  const refused = await ui.postJson('api/resume', { family: 'attempt', id: 'att_1' });
  assert.equal(refused.status, 400);
  assert.match(JSON.stringify(refused.body), /no conversation of it was saved/);
  assert.equal(resumeLaunches(env).length, 0);
  assert.deepEqual(env.readPendingLaunches(), []);

  saveConversation(env, 'att-conv', 1);
  assert.equal((await ui.postJson('api/resume', { family: 'attempt', id: 'att_1' })).status, 200);
  endAttempt(env, 'page', 'done');
  const run = await env.runWrapper({});
  assert.equal(run.code, 1);
  assert.match(run.output, /marked done/);
  assert.equal(env.logs('claude').filter((call) => !call.argv.includes('--version')).length, 0, 'never a fresh conversation instead');
  assert.deepEqual(env.readPendingLaunches(), []);
});

test('a failed Orca launch leaves the record as it was and strands nothing', async (t) => {
  const env = setup(t);
  startAttempt(env);
  saveConversation(env, 'att-conv', 1);
  const ui = await openUi(t, env, { STUB_ORCA_LAUNCH_FAIL: '1' });
  const before = env.events().length;
  assert.notEqual((await ui.postJson('api/resume', { family: 'attempt', id: 'att_1' })).status, 200);
  assert.equal(env.events().length, before);
  assert.deepEqual(env.readPendingLaunches(), []);
});

test('a stranded pending record does not block Resume, while a fresh one does and is blocked by it', async (t) => {
  const env = setup(t);
  startAttempt(env);
  saveConversation(env, 'att-conv', 1);
  const waiting = (key: string, minutesAgo: number): void => {
    mkdirSync(env.pendingDir, { recursive: true });
    writeFileSync(
      join(env.pendingDir, `${Buffer.from(key).toString('base64url')}.json`),
      JSON.stringify({ v: 1, id: 'pln', ts: new Date(Date.now() - minutesAgo * 60_000).toISOString(), key, kind: 'resume', family: 'attempt', record: 'att_1', route: SONNET, prompt: '' }),
    );
  };
  const ui = await openUi(t, env);
  waiting(`attempt:${env.worktree}`, 0);
  const refused = await ui.postJson('api/resume', { family: 'attempt', id: 'att_1' });
  assert.equal(refused.status, 400);
  assert.match(JSON.stringify(refused.body), /a launch is already waiting/);

  waiting(`attempt:${env.worktree}`, 6);
  waiting(`resume:${env.worktree}`, 6);
  assert.equal((await ui.postJson('api/resume', { family: 'attempt', id: 'att_1' })).status, 200);
  assert.deepEqual(env.readPendingLaunches().map((record) => record['key']), [`resume:${env.worktree}`]);

  const review = await ui.postJson('api/review', { attempt: 'att_1' });
  assert.equal(review.status, 400);
  assert.match(JSON.stringify(review.body), /already waiting for its tab/);
});
