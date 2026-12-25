import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { DshSessionFixture } from './helpers/dsh-session.js';
import { createTestEnv, type TestEnv, type UiServer } from './helpers/harness.js';

const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };
const OPUS = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-opus-5-5', effort: 'high' };
const FLASH = { harness: 'dsh-tui', harnessVersion: '0.20.1', model: 'deepseek-flash', effort: 'high' };

const DONE_LINE = 'Committed the widget.\n\nImplement result: committed';
const REVIEW_LINES = 'Fixed one rule break.\n\nDefects fixed: 0\nJudgement calls applied: 0\nReview result: fixed 1, judgement calls 0';

let seq = 0;
function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_fin_${seq}`, ts, type, ...body });
}

const TICKET = { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' };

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

/** Minutes after the Attempt's start, which is a minute in the past so live transcripts come after it. */
const T0 = Date.now() - 60 * 60 * 1000;
function at(minutes: number): string {
  return new Date(T0 + minutes * 60 * 1000).toISOString();
}

function git(env: TestEnv, args: string[]): string {
  return execFileSync('git', args, { cwd: env.worktree, encoding: 'utf8' }).trim();
}

function commit(env: TestEnv, file: string, message: string): string {
  writeFileSync(join(env.worktree, file), `${message}\n`);
  git(env, ['add', file]);
  git(env, ['commit', '-m', message]);
  return git(env, ['rev-parse', 'HEAD']);
}

function issue42(env: TestEnv): void {
  env.setIssues([
    {
      number: 42,
      title: 'Build the widget',
      url: 'https://github.com/acme/widgets/issues/42',
      labels: [{ name: 'ready-for-agent' }],
      blockedBy: { nodes: [], totalCount: 0 },
    },
  ]);
}

/** `cph ui` with its watcher loop off, so nothing but the test writes to the store. */
function quietUi(env: TestEnv): Promise<UiServer> {
  return env.startUi({ env: { CPH_UI_WATCH_MS: '0' } });
}

interface Reads {
  inFlight: boolean | undefined;
  card: boolean | undefined;
  cardAttempt: boolean | undefined;
  detailAttempt: boolean | undefined;
  detailReview: boolean | undefined;
  stage: string | undefined;
}

/** Where the page shows Finished: the in-flight list, the card, and the Ticket detail's history. */
async function reads(ui: UiServer): Promise<Reads> {
  const inFlight = (await ui.getJson('api/in-flight')).body as { attempts: Array<{ finished?: boolean }> };
  const board = (await ui.getJson('api/board?repo=acme/widgets')).body as {
    tickets: Array<{ finished?: boolean; stage: string; attempt: { finished?: boolean } | null }>;
  };
  const detail = (await ui.getJson('api/ticket?repo=acme/widgets&issue=42')).body as {
    attempts: Array<{ finished?: boolean; reviewRun: { finished?: boolean } | null }>;
  };
  const card = board.tickets[0];
  return {
    inFlight: inFlight.attempts[0]?.finished,
    card: card?.finished,
    cardAttempt: card?.attempt?.finished,
    detailAttempt: detail.attempts.at(-1)?.finished,
    detailReview: detail.attempts.at(-1)?.reviewRun?.finished,
    stage: card?.stage,
  };
}

test('an in-flight Attempt that wrote the result line and committed reads as Finished everywhere, and writes nothing', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  issue42(env);
  start(env, 'att_1', at(0));
  commit(env, 'widget.txt', 'add the widget');
  new SessionFixture(env.claudeConfig, env.worktree, 'pinned').skill(at(1), 'implement', '42').said(at(10), DONE_LINE).write();

  const ui = await quietUi(env);
  t.after(() => ui.stop());
  const before = env.events().length;
  assert.deepEqual(await reads(ui), {
    inFlight: true,
    card: true,
    cardAttempt: true,
    detailAttempt: true,
    detailReview: undefined,
    stage: 'implementing',
  });
  assert.equal(env.events().length, before, 'Finished is read, never recorded');
});

test('an Attempt without the result line, or with no commit of its own, is not Finished', async (t) => {
  for (const variant of ['no line', 'no commit', 'only a handoff commit', 'line not last'] as const) {
    const env = createTestEnv();
    t.after(() => env.cleanup());
    issue42(env);
    const base = git(env, ['rev-parse', 'HEAD']);
    let handoff: Array<{ sha: string; subject: string }> | undefined;
    if (variant === 'only a handoff commit') {
      const sha = commit(env, 'grill.txt', 'record the grill decisions');
      handoff = [{ sha, subject: 'record the grill decisions' }];
    }
    start(env, 'att_1', at(0), { base: { branch: 'main', sha: base }, ...(handoff === undefined ? {} : { handoff }) });
    if (variant === 'no line' || variant === 'line not last') {
      commit(env, 'widget.txt', 'add the widget');
    }
    const text = variant === 'no line' ? 'Should I use a knob or a dial?' : variant === 'line not last' ? `${DONE_LINE}\n\nOne question first?` : DONE_LINE;
    new SessionFixture(env.claudeConfig, env.worktree, 'pinned').skill(at(1), 'implement', '42').said(at(10), text).write();

    const ui = await quietUi(env);
    const read = await reads(ui);
    await ui.stop();
    assert.equal(read.inFlight, false, variant);
    assert.equal(read.card, false, variant);
    assert.equal(read.detailAttempt, false, variant);
  }
});

test('more assistant text after the result line, with no human turn, is not Finished', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  issue42(env);
  start(env, 'att_1', at(0));
  commit(env, 'widget.txt', 'add the widget');
  new SessionFixture(env.claudeConfig, env.worktree, 'pinned')
    .skill(at(1), 'implement', '42')
    .said(at(10), DONE_LINE)
    .said(at(11), 'Actually, one question: knob or dial?')
    .write();

  const ui = await quietUi(env);
  t.after(() => ui.stop());
  assert.equal((await reads(ui)).inFlight, false, 'the last assistant message has no result line');
});

test('a Follow-up turn after the result line clears Finished, and a new result line sets it again', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  issue42(env);
  start(env, 'att_1', at(0));
  commit(env, 'widget.txt', 'add the widget');
  const session = new SessionFixture(env.claudeConfig, env.worktree, 'pinned')
    .skill(at(1), 'implement', '42')
    .said(at(10), DONE_LINE)
    .human(at(12), 'also handle the empty case');
  session.write();

  const ui = await quietUi(env);
  t.after(() => ui.stop());
  assert.equal((await reads(ui)).inFlight, false, 'the follow-up clears it');

  session.said(at(20), DONE_LINE).write();
  assert.equal((await reads(ui)).inFlight, true, 'the agent said so again');
});

test('an in-flight Review with the Review result lines reads as Finished, and stays In review', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  issue42(env);
  start(env, 'att_1', at(0));
  commit(env, 'widget.txt', 'add the widget');
  startReview(env, 'rev_1', 'att_1', at(30));
  new SessionFixture(env.claudeConfig, env.worktree, 'rev-pinned').skill(at(31), 'review', '42').said(at(40), REVIEW_LINES).write();

  const ui = await quietUi(env);
  t.after(() => ui.stop());
  const before = env.events().length;
  const read = await reads(ui);
  assert.equal(read.card, true);
  assert.equal(read.detailReview, true);
  assert.equal(read.detailAttempt, false, 'the ended Attempt is not Finished itself');
  assert.equal(read.stage, 'in-review');
  assert.equal(env.events().length, before);
});

test('Finished is worked out from dsh sessions too, for an Attempt and for a Review', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  issue42(env);
  start(env, 'att_1', at(0), { route: FLASH, tier: 'flash-high', launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: null, claudeConfigDir: null } });
  commit(env, 'widget.txt', 'add the widget');
  const attemptSession = new DshSessionFixture(env.dshHome, env.worktree)
    .command(at(1), 'implement')
    .human(at(1), '/implement 42')
    .assistant(at(10), { output: 5 }, { text: DONE_LINE });
  attemptSession.write();

  const ui = await quietUi(env);
  t.after(() => ui.stop());
  assert.equal((await reads(ui)).inFlight, true, 'the dsh Attempt is Finished');

  attemptSession.human(at(12), 'one more thing').write();
  assert.equal((await reads(ui)).inFlight, false, 'a dsh follow-up clears it');

  startReview(env, 'rev_1', 'att_1', at(30), FLASH);
  new DshSessionFixture(env.dshHome, env.worktree)
    .command(at(31), 'review')
    .human(at(31), '/review 42')
    .assistant(at(40), { output: 5 }, { text: REVIEW_LINES })
    .write();
  assert.equal((await reads(ui)).detailReview, true, 'the dsh Review is Finished');
});

test('the revision moves with new events and with Finished, stays put otherwise, and asks gh nothing', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  issue42(env);
  start(env, 'att_1', at(0));
  commit(env, 'widget.txt', 'add the widget');
  const session = new SessionFixture(env.claudeConfig, env.worktree, 'pinned').skill(at(1), 'implement', '42');
  session.write();

  const ui = await quietUi(env);
  t.after(() => ui.stop());
  const revision = async (): Promise<string> => {
    const answer = await ui.getJson('api/changes');
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return (answer.body as { revision: string }).revision;
  };
  const ghCalls = env.logs('gh').length;

  const first = await revision();
  assert.equal(typeof first, 'string');
  assert.equal(await revision(), first, 'nothing changed');

  session.said(at(10), DONE_LINE).write();
  const finished = await revision();
  assert.notEqual(finished, first, 'Finished started');

  session.human(at(12), 'and the empty case').write();
  const cleared = await revision();
  assert.notEqual(cleared, finished, 'Finished stopped');

  append(env, 'attempt.annotated', at(13), { attempt: 'att_1', note: 'a note' });
  assert.notEqual(await revision(), cleared, 'a new event');
  assert.equal(env.logs('gh').length, ghCalls, 'the revision asks gh nothing');
});
