import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { DshSessionFixture } from './helpers/dsh-session.js';
import { CLI_PATH, createTestEnv, stubRuns, type StubRun, type TestEnv } from './helpers/harness.js';

/** The one message cph sends on a Resume, spelled out: old transcripts hold these exact words. */
const MESSAGE = 'cph: your Harness stopped and this conversation was reopened. Continue where you left off.';

const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };
const FLASH = { harness: 'dsh-tui', harnessVersion: '0.20.1', model: 'deepseek-flash', effort: 'high' };
const DONE_LINE = 'Committed the widget.\n\nImplement result: committed';
const TICKET = { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' };

/** Minutes after a start an hour ago. */
const T0 = Date.now() - 60 * 60 * 1000;
function at(minutes: number): string {
  return new Date(T0 + minutes * 60 * 1000).toISOString();
}

let seq = 0;
function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_res_${seq}`, ts, type, ...body });
}

function git(env: TestEnv, args: string[]): string {
  return execFileSync('git', args, { cwd: env.worktree, encoding: 'utf8' }).trim();
}

function commit(env: TestEnv, file: string): void {
  writeFileSync(join(env.worktree, file), `${file}\n`);
  git(env, ['add', file]);
  git(env, ['commit', '-m', `add ${file}`]);
}

function launchOf(env: TestEnv, sessionId: string | null): Record<string, unknown> {
  return { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId, claudeConfigDir: sessionId === null ? null : env.claudeConfig };
}

function startAttempt(env: TestEnv, ts = at(0), patch: Record<string, unknown> = {}): void {
  append(env, 'attempt.started', ts, {
    attempt: 'att_1',
    ticket: TICKET,
    phase: 'build',
    kind: 'implement',
    worktree: env.worktree,
    branch: 'issue-42',
    base: { branch: 'main', sha: git(env, ['rev-parse', 'HEAD']) },
    launch: launchOf(env, 'pinned'),
    route: SONNET,
    tier: 'sonnet-high',
    ladderVersion: 1,
    tags: [],
    prevAttempt: null,
    escalation: null,
    ...patch,
  });
}

function newest(env: TestEnv, type: string): Record<string, unknown> {
  const found = env.events().filter((event) => event['type'] === type).at(-1);
  assert.ok(found, `no ${type}`);
  return found;
}

test("cph's Resume message is no human turn: it adds no Follow-up turn and leaves Finished alone, on both Harnesses", async (t) => {
  for (const harness of ['claude', 'dsh'] as const) {
    const env = createTestEnv();
    t.after(() => env.cleanup());
    startAttempt(env, at(0), harness === 'claude' ? {} : { route: FLASH, launch: launchOf(env, null) });
    commit(env, 'knob.txt');
    if (harness === 'claude') {
      new SessionFixture(env.claudeConfig, env.worktree, 'pinned')
        .skill(at(1), 'implement', '42')
        .human(at(2), 'and the knob')
        .said(at(3), DONE_LINE)
        .human(at(4), MESSAGE)
        .write();
    } else {
      new DshSessionFixture(env.dshHome, env.worktree)
        .command(at(1), 'implement')
        .human(at(1), '/implement 42')
        .human(at(2), 'and the knob')
        .assistant(at(3), { output: 5 }, { text: DONE_LINE })
        .human(at(4), MESSAGE)
        .write();
    }
    const ui = await env.startUi({ env: { CPH_UI_WATCH_MS: '0' } });
    const { attempts } = (await ui.getJson('api/in-flight')).body as { attempts: Array<{ finished: boolean }> };
    await ui.stop();
    assert.equal(attempts[0]?.finished, true, harness);

    assert.equal((await env.runCli(['collect'])).code, 0);
    const snapshot = newest(env, 'attempt.observed');
    assert.equal(snapshot['humanTurns'], 2, harness);
    // Claude's first message was a command, so its one Follow-up turn is taken off by the first-turn allowance.
    assert.equal(snapshot['followUpTurns'], harness === 'claude' ? 0 : 1, harness);
  }
});

test("a resumed session's snapshot takes in the conversation it was resumed on, and still no neighbour's", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  append(env, 'session.started', at(0), {
    session: 'ses_1',
    kind: 'triage',
    project: { repo: 'acme/widgets' },
    issue: 42,
    worktree: env.worktree,
    launch: launchOf(env, 'pinned'),
    route: SONNET,
  });
  append(env, 'session.resumed', at(20), { session: 'ses_1', conversation: 'cleared', trigger: 'automatic' });
  for (const [id, output] of [['pinned', 10], ['cleared', 200], ['by-hand', 4000]] as const) {
    new SessionFixture(env.claudeConfig, env.worktree, id)
      .human(at(5), 'hello')
      .assistant(at(6), 'claude-sonnet-5-5', 'high', { output })
      .assistant(at(25), 'claude-sonnet-5-5', 'high', { output })
      .write();
  }
  assert.equal((await env.runCli(['collect'])).code, 0);
  const tokens = newest(env, 'session.observed')['tokens'] as Array<{ output: number }>;
  assert.equal(tokens.reduce((sum, bucket) => sum + bucket.output, 0), 2 * 10 + 2 * 200);
});

test("a resumed session's snapshot counts every conversation it was cleared to, before and after the Resume", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  append(env, 'session.started', at(0), {
    session: 'ses_1',
    kind: 'triage',
    project: { repo: 'acme/widgets' },
    issue: 42,
    worktree: env.worktree,
    launch: launchOf(env, 'pinned'),
    route: SONNET,
  });
  append(env, 'session.resumed', at(20), { session: 'ses_1', conversation: 'third', trigger: 'automatic' });
  for (const [id, after, minute, output] of [
    ['pinned', null, 5, 1],
    ['second', 'pinned', 10, 20],
    ['third', 'second', 15, 300],
    ['fourth', 'third', 25, 4000],
    ['by-hand', null, 25, 50000],
  ] as const) {
    const session = new SessionFixture(env.claudeConfig, env.worktree, id);
    if (after !== null) session.clearedFrom(after);
    session.human(at(minute), 'hello').assistant(at(minute + 1), 'claude-sonnet-5-5', 'high', { output }).write();
  }
  assert.equal((await env.runCli(['collect'])).code, 0);
  const tokens = newest(env, 'session.observed')['tokens'] as Array<{ output: number }>;
  assert.equal(tokens.reduce((sum, bucket) => sum + bucket.output, 0), 4321);
});

/** The launches of a stub Harness, its version checks left out. */
function launches(env: TestEnv, name: 'claude' | 'dsh-tui'): string[][] {
  return env.logs(name).map((call) => call.argv).filter((argv) => !argv.includes('--version'));
}

function ofType(env: TestEnv, type: string): Array<Record<string, unknown>> {
  return env.events().filter((event) => event['type'] === type);
}

/** The test worktree's branch already holds one commit when an Attempt starts. */
const COMMITS_BEFORE = 1;

const NO_MINIMUM = { CPH_RESUME_MIN_MS: '0' };

test('a crashed Attempt is resumed in the same tab on its own conversation and Route, and keeps its ID', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();
  await env.runWrapper({
    // As Orca passes them: the prompt is a bare argument.
    args: ['--dangerously-skip-permissions', '/implement 42'],
    env: { ...stubRuns({ exit: 137, shell: 'echo a > a && git add a && git commit -m "add a"' }, { shell: 'echo b > b && git add b && git commit -m "add b"' }) },
  });

  const [first, second, ...rest] = launches(env, 'claude');
  assert.equal(rest.length, 0);
  const id = first?.[first.indexOf('--session-id') + 1];
  const route = first?.slice(0, 4);
  assert.deepEqual(second, [...(route ?? []), '--resume', id, MESSAGE, '--dangerously-skip-permissions']);

  assert.equal(ofType(env, 'attempt.started').length, 1);
  const attempt = ofType(env, 'attempt.started')[0]?.['attempt'];
  const [resumed] = ofType(env, 'attempt.resumed');
  assert.equal(resumed?.['attempt'], attempt);
  assert.equal(resumed?.['conversation'], id);
  assert.equal(resumed?.['trigger'], 'automatic');
  assert.deepEqual(ofType(env, 'attempt.ended').map((event) => event['reason']), ['done']);

  const snapshot = newest(env, 'attempt.observed');
  assert.equal(snapshot['attempt'], attempt);
  const { hand, harness } = snapshot['commits'] as { hand: unknown[]; harness: unknown[] };
  assert.equal(hand.length + harness.length, 2 + COMMITS_BEFORE, 'one commit from before the crash and one from after');
  const tokens = snapshot['tokens'] as Array<{ output: number }>;
  assert.equal(tokens.reduce((sum, bucket) => sum + bucket.output, 0), 20);
  assert.equal(snapshot['followUpTurns'], 0);
});

test('a crashed dsh Attempt is resumed by its session ID with its saved preferences written again', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch({ args: ['--tier', 'flash-high'] });
  const prefs = join(env.home, '.dsh-tui', 'model.json');
  await env.runWrapper({ wrapper: 'dsh', env: stubRuns({ exit: 1, shell: `echo '{}' > ${prefs}` }, {}) });

  assert.deepEqual(launches(env, 'dsh-tui'), [
    ['.', '--', '/implement 42'],
    ['.', '--resume=dsh-first', '--', MESSAGE],
  ]);
  assert.match(readFileSync(prefs, 'utf8'), /deepseek/);
  assert.equal(ofType(env, 'attempt.resumed')[0]?.['conversation'], 'dsh-first');
  assert.equal(newest(env, 'attempt.observed')['followUpTurns'], 0);
});

test('after 3 automatic Resumes the end menu shows, and resuming from it records no end and counts afresh', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();
  const session = env.startWrapper({ env: { ...NO_MINIMUM, ...stubRuns({ exit: 1 }) } });
  await session.waitFor(/\[r\]esume/);
  assert.equal(launches(env, 'claude').length, 4);
  assert.equal(ofType(env, 'attempt.ended').length, 0);

  session.type('r');
  await session.waitFor(/\[r\]esume/);
  assert.equal(launches(env, 'claude').length, 8);
  assert.deepEqual(ofType(env, 'attempt.resumed').map((event) => event['trigger']), [
    ...Array<string>(3).fill('automatic'),
    'asked',
    ...Array<string>(3).fill('automatic'),
  ]);
  assert.equal(ofType(env, 'attempt.ended').length, 0);
  session.type('\r');
  await session.exited;
  assert.equal(ofType(env, 'attempt.ended').length, 1);
});

test('a Harness that dies again within a minute is not resumed a second time', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();
  await env.runWrapper({ env: stubRuns({ exit: 1 }) });
  assert.equal(launches(env, 'claude').length, 2);
});

test('the end menu offers Resume after a clean exit too, and not without a conversation', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();
  const session = env.startWrapper({ env: stubRuns({ exit: 0 }) });
  await session.waitFor(/\[r\]esume/);
  session.type('r');
  await session.waitFor(/\[r\]esume/);
  assert.equal(launches(env, 'claude').length, 2);
  session.type('\r');
  await session.exited;

  const bare = createTestEnv();
  t.after(() => bare.cleanup());
  await bare.planLaunch();
  const ended = await bare.runWrapper({ env: stubRuns({ exit: 1, saves: false }) });
  assert.doesNotMatch(ended.output, /\[r\]esume/);
  assert.equal(launches(bare, 'claude').length, 1);
});

test('a Resume after /clear opens the newest conversation', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();
  await env.runWrapper({ env: stubRuns({ exit: 1, clearsTo: 'cleared' }, {}) });
  const second = launches(env, 'claude')[1] ?? [];
  assert.equal(second[second.indexOf('--resume') + 1], 'cleared');
});

test('work that is Finished, ended elsewhere, or whose worktree is gone is not resumed by itself', async (t) => {
  const cases: Array<[string, (env: TestEnv) => StubRun]> = [
    ['Finished', () => ({ exit: 1, says: DONE_LINE, shell: 'echo a > a && git add a && git commit -m "add a"' })],
    ['ended elsewhere', () => ({ exit: 143, shell: `node ${CLI_PATH} abandon` })],
    ['worktree gone', (env) => ({ exit: 143, shell: `mv ${env.worktree} ${env.root}/moved` })],
    ['tab closed', () => ({ exit: 129 })],
  ];
  for (const [name, run] of cases) {
    const env = createTestEnv();
    t.after(() => env.cleanup());
    await env.planLaunch();
    await env.runWrapper({ env: { ...NO_MINIMUM, ...stubRuns(run(env)) } });
    assert.equal(launches(env, 'claude').length, 1, name);
    assert.equal(ofType(env, 'attempt.resumed').length, 0, name);
  }
});

test('Remove anyway ends a Planning session before stopping it, so its SIGTERM exit is not resumed', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  writePending(env, { key: `worktree:${env.worktree}`, kind: 'grill', project: { repo: 'acme/widgets' }, issue: 42 });
  // What Remove anyway logs before it signals the Harness.
  const script = `id=$(grep -o 'ses_[0-9a-f-]*' ${env.cphHome}/events.jsonl | head -1); printf '{"v":1,"id":"e","ts":"%s","type":"session.ended","session":"%s","via":"removed","exitCode":null}\\n' "$(date -u +%FT%T.999Z)" "$id" >> ${env.cphHome}/events.jsonl`;
  await env.runWrapper({ env: { ...NO_MINIMUM, ...stubRuns({ exit: 143, shell: script }) } });
  assert.equal(launches(env, 'claude').length, 1);
  assert.equal(ofType(env, 'session.resumed').length, 0);
});

let pending = 0;
/** Writes a pending record as a launch planner would have. */
function writePending(env: TestEnv, record: Record<string, unknown>, ts = new Date().toISOString()): void {
  pending += 1;
  const route = { harness: 'claude-code', model: 'claude-opus-5-6', effort: 'medium' };
  mkdirSync(env.pendingDir, { recursive: true });
  writeFileSync(
    join(env.pendingDir, `${Buffer.from(String(record['key'])).toString('base64url')}.json`),
    JSON.stringify({ v: 1, id: `pln_${pending}`, ts, route, prompt: '/go', ...record }),
  );
}

test('a crashed Review, Planning session, Retro session and Walkthrough are each resumed, then recorded as ended', async (t) => {
  const router = { size: 'M', verifiable: true, source: 'label', pick: { tier: 'opus-medium', route: SONNET } };
  const project = { repo: 'acme/widgets' };
  const kinds: Array<[string, Record<string, unknown>]> = [
    ['review', { kind: 'review', attempt: 'att_1', project, issue: 42, tier: 'opus-medium', ladderVersion: 1, router, tags: [], override: false }],
    ['session', { kind: 'triage', project, issue: 42 }],
    ['retro', { kind: 'retro', attempt: 'att_1', project, issue: 42 }],
    ['walkthrough', { kind: 'walkthrough', project, pr: 7, head: 'abc', fork: false }],
  ];
  await Promise.all(
    kinds.map(async ([family, record]) => {
      const env = createTestEnv();
      t.after(() => env.cleanup());
      startAttempt(env);
      append(env, 'attempt.ended', at(5), { attempt: 'att_1', via: 'menu', reason: 'done', blame: null });
      writePending(env, { ...record, key: family === 'review' ? `review:${env.worktree}` : `worktree:${env.worktree}` });
      await env.runWrapper({ env: { ...NO_MINIMUM, ...stubRuns({ exit: 1, clearsTo: 'cleared' }, { exit: 1 }) } });

      const id = ofType(env, `${family}.started`)[0]?.[family];
      assert.equal(typeof id, 'string', family);
      assert.deepEqual(
        ofType(env, `${family}.resumed`).map((event) => [event[family], event['conversation'], event['trigger']]),
        Array(3).fill([id, 'cleared', 'automatic']),
        family,
      );
      assert.deepEqual(ofType(env, `${family}.ended`).map((event) => [event['via'], event['exitCode']]), [['exit', 1]], family);
      assert.equal(launches(env, 'claude').length, 4, family);
    }),
  );
});

test("a crashed Triage never resumes a neighbour's conversation in the main worktree", async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  writePending(env, { key: `worktree:${env.worktree}`, kind: 'triage', project: { repo: 'acme/widgets' }, issue: null });
  const later = new Date(Date.now() + 60_000).toISOString();
  new SessionFixture(env.claudeConfig, env.worktree, 'by-hand').human(later, 'something else').said(later, 'sure').write();
  await env.runWrapper({ env: stubRuns({ exit: 1 }, {}) });
  const [first, second] = launches(env, 'claude');
  assert.equal(second?.[second.indexOf('--resume') + 1], first?.[first.indexOf('--session-id') + 1]);
});

test("a crashed Review never resumes its Attempt's conversation, still in use in the Attempt's tab, on either Harness", async (t) => {
  const later = new Date(Date.now() + 60_000).toISOString();
  const router = { size: 'M', verifiable: true, source: 'label', pick: { tier: 'opus-medium', route: SONNET } };
  const review = { kind: 'review', attempt: 'att_1', project: { repo: 'acme/widgets' }, issue: 42, tier: 'opus-medium', ladderVersion: 1, router, tags: [], override: false };
  for (const harness of ['claude', 'dsh'] as const) {
    const env = createTestEnv();
    t.after(() => env.cleanup());
    const dsh = harness === 'dsh';
    startAttempt(env, at(0), dsh ? { route: FLASH, launch: launchOf(env, null) } : {});
    if (dsh) {
      new DshSessionFixture(env.dshHome, env.worktree).human(at(1), '/implement 42').human(later, 'one more thing').write();
    } else {
      new SessionFixture(env.claudeConfig, env.worktree, 'pinned').skill(at(1), 'implement', '42').human(later, 'one more thing').write();
    }
    writePending(env, { ...review, key: `review:${env.worktree}`, ...(dsh ? { route: { harness: 'dsh-tui', model: 'deepseek-flash', effort: 'high' } } : {}) });
    await env.runWrapper({ wrapper: harness, env: stubRuns({ exit: 1 }, {}) });
    const [first, second] = launches(env, dsh ? 'dsh-tui' : 'claude');
    if (dsh) assert.equal(second?.[1], '--resume=dsh-first');
    else assert.equal(second?.[second.indexOf('--resume') + 1], first?.[first.indexOf('--session-id') + 1]);
  }
});

test('closing the tab of a resumed Attempt records its end with no reason', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();
  const session = env.startWrapper({ env: stubRuns({ exit: 1 }, { waitFor: join(env.root, 'never') }) });
  await session.waitFor(/stub run 1 waiting/);
  session.signal('SIGHUP');
  await session.exited;
  assert.deepEqual(ofType(env, 'attempt.ended').map((event) => event['via']), ['sighup']);
});
