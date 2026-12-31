import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { DshSessionFixture } from './helpers/dsh-session.js';
import { createTestEnv, type TestEnv } from './helpers/harness.js';
import { project } from '../src/projection.js';
import type { StoredEvent } from '../src/store.js';

const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };
const FLASH = { harness: 'dsh-tui', harnessVersion: '0.20.1', model: 'deepseek-flash', effort: 'high' };

let seq = 0;
function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_${seq}`, ts, type, ...body });
}

function start(env: TestEnv, attempt: string, ts: string, patch: Record<string, unknown> = {}): void {
  append(env, 'attempt.started', ts, {
    attempt,
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    phase: 'build',
    worktree: env.worktree,
    branch: 'issue-42',
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: 'pinned' },
    route: SONNET,
    tier: 'sonnet-high',
    ladderVersion: 1,
    tags: [],
    prevAttempt: null,
    escalation: null,
    ...patch,
  });
}

function end(env: TestEnv, attempt: string, ts: string, reason: string | null = 'done'): void {
  append(env, 'attempt.ended', ts, { attempt, via: 'menu', reason, blame: null });
}

const T0 = Date.parse('2026-11-20T10:05:00.000Z');
function at(minutes: number): string {
  return new Date(T0 + minutes * 60 * 1000).toISOString();
}

function observed(env: TestEnv, attempt = 'att_1'): Record<string, unknown> {
  const snapshots = env.events().filter((event) => event['type'] === 'attempt.observed' && event['attempt'] === attempt);
  const latest = snapshots.at(-1);
  assert.ok(latest, `no attempt.observed for ${attempt}`);
  return latest;
}

function git(env: TestEnv, args: string[], committerDate?: string): string {
  const dated = committerDate === undefined ? {} : { env: { ...process.env, GIT_COMMITTER_DATE: committerDate } };
  return execFileSync('git', args, { cwd: env.worktree, encoding: 'utf8', ...dated }).trim();
}

/** Writes a file and commits it in the worktree, as the Harness or the human would, dated `date` when given. */
function commit(env: TestEnv, file: string, content: string, message: string, date?: string): string {
  writeFileSync(join(env.worktree, file), content);
  git(env, ['add', file]);
  git(env, ['commit', '-m', message], date);
  return git(env, ['rev-parse', 'HEAD']);
}

test('cph collect tells Harness commits from Hand commits on the local branch when there is no PR', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const base = git(env, ['rev-parse', 'HEAD']);
  start(env, 'att_1', at(0), { base: { branch: 'main', sha: base } });
  end(env, 'att_1', at(30));

  const harnessSha = commit(env, 'harness.txt', 'harness\n', 'add the widget');
  const handSha = commit(env, 'hand.txt', 'hand\n', 'fix the widget by hand');

  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(1), 'build it')
    .toolCall(at(2), 'toolu_1', 'Bash', { command: 'git commit -m "add the widget"' })
    .toolResult(
      at(2),
      'toolu_1',
      `[issue-42 ${harnessSha.slice(0, 7)}] add the widget\n 1 file changed, 1 insertion(+)\n`,
    )
    .write();

  const result = await env.runCli(['collect']);
  assert.equal(result.code, 0, result.output);

  const snapshot = observed(env);
  assert.deepEqual(snapshot['commits'], { harness: [harnessSha], hand: [handSha], uncertain: false });
  assert.equal(snapshot['pr'], null);
});

test('cph collect marks an Attempt uncertain when a rebase leaves only commit messages to match', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const base = git(env, ['rev-parse', 'HEAD']);
  start(env, 'att_1', at(0), { base: { branch: 'main', sha: base } });
  end(env, 'att_1', at(30));

  // The branch was rebased, so the SHA in the transcript's output is no longer the one on the branch.
  const harnessSha = commit(env, 'harness.txt', 'harness\n', 'add the widget');
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(1), 'build it')
    .toolCall(at(2), 'toolu_1', 'Bash', { command: 'git commit -m "add the widget"' })
    .toolResult(at(2), 'toolu_1', '[issue-42 0123abc] add the widget\n 1 file changed, 1 insertion(+)\n')
    .write();

  await env.runCli(['collect']);
  const snapshot = observed(env);
  assert.deepEqual(snapshot['commits'], { harness: [harnessSha], hand: [], uncertain: true });
});

test('cph collect matches a longer abbreviated SHA, such as git log --oneline prints in a big repo', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const base = git(env, ['rev-parse', 'HEAD']);
  start(env, 'att_1', at(0), { base: { branch: 'main', sha: base } });
  end(env, 'att_1', at(30));

  // `git commit -q` prints nothing; the SHA only shows up in the `git log` run alongside it.
  const harnessSha = commit(env, 'harness.txt', 'harness\n', 'add the widget');
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(1), 'build it')
    .toolCall(at(2), 'toolu_1', 'Bash', { command: 'git commit -q -m "add the widget" && git log --oneline -1' })
    .toolResult(at(2), 'toolu_1', `${harnessSha.slice(0, 9)} feat: widget\n`)
    .write();

  await env.runCli(['collect']);
  assert.deepEqual(observed(env)['commits'], { harness: [harnessSha], hand: [], uncertain: false });
});

test('cph collect does not take a hex run that only starts like the SHA', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const base = git(env, ['rev-parse', 'HEAD']);
  start(env, 'att_1', at(0), { base: { branch: 'main', sha: base } });
  end(env, 'att_1', at(30));

  const handSha = commit(env, 'hand.txt', 'hand\n', 'fix the widget by hand');
  const lastHex = handSha[7] === '0' ? '1' : '0';
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(1), 'build it')
    .toolCall(at(2), 'toolu_1', 'Bash', { command: 'git commit -m "something else"' })
    .toolResult(at(2), 'toolu_1', `[issue-42 ${handSha.slice(0, 7)}${lastHex}] something else\n`)
    .write();

  await env.runCli(['collect']);
  assert.deepEqual(observed(env)['commits'], { harness: [], hand: [handSha], uncertain: false });
});

test('cph collect reads dsh git commit calls and matches them by their output', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const base = git(env, ['rev-parse', 'HEAD']);
  start(env, 'att_1', at(0), {
    base: { branch: 'main', sha: base },
    route: FLASH,
    tier: 'flash-high',
  });
  end(env, 'att_1', at(30));

  const harnessSha = commit(env, 'harness.txt', 'harness\n', 'add the widget');
  new DshSessionFixture(env.dshHome, env.worktree)
    .selection(at(1), 'deepseek-flash', 'high')
    .human(at(1), 'build it')
    .toolCall(
      at(2),
      'bash',
      '{"command":"git commit -m \\"add the widget\\""}',
      `commit ${harnessSha.slice(0, 7)} add the widget\n`,
    )
    .write();

  await env.runCli(['collect']);
  assert.deepEqual(observed(env)['commits'], { harness: [harnessSha], hand: [], uncertain: false });
});

test('cph collect takes the PR from the transcript pr-link, records its state and settles once merged', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const base = git(env, ['rev-parse', 'HEAD']);
  start(env, 'att_1', at(0), { base: { branch: 'main', sha: base } });
  end(env, 'att_1', at(30));

  const prSha = 'a'.repeat(40);
  const mergeSha = 'f'.repeat(40);
  const url = 'https://github.com/acme/widgets/pull/7';
  env.setPrs([
    {
      number: 7,
      url,
      state: 'MERGED',
      mergedAt: '2026-11-21T12:00:00Z',
      mergeCommit: { oid: mergeSha },
      commits: [{ oid: prSha, messageHeadline: 'add the widget', messageBody: '' }],
    },
  ]);

  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(1), 'build it')
    .toolCall(at(2), 'toolu_1', 'Bash', { command: 'git commit -m "add the widget"' })
    .toolResult(at(2), 'toolu_1', `[issue-42 ${prSha.slice(0, 7)}] add the widget\n 1 file changed\n`)
    .prLink(at(10), 7, url, 'acme/widgets')
    .write();

  const result = await env.runCli(['collect']);
  assert.equal(result.code, 0, result.output);

  const snapshot = observed(env);
  assert.deepEqual(snapshot['pr'], {
    url,
    number: 7,
    state: 'merged',
    mergedAt: '2026-11-21T12:00:00Z',
    mergeSha,
  });
  assert.deepEqual(snapshot['commits'], { harness: [prSha], hand: [], uncertain: false });

  // The sweep reads its PRs in one batched query, and the pr-link record wins over a branch lookup.
  const calls = env.ghCalls();
  assert.ok(calls.some((call) => call.argv[0] === 'api' && call.argv.some((arg) => arg.includes('pullRequest(number: 7)'))), result.output);
  assert.ok(!calls.some((call) => call.argv[0] === 'pr'), 'no gh pr call is made');

  // The merged PR makes the Attempt Settled, so a later sweep writes nothing more.
  const snapshots = (): number =>
    env.events().filter((event) => event['type'] === 'attempt.observed' && event['attempt'] === 'att_1').length;
  assert.equal(snapshots(), 1);
  await env.runCli(['collect']);
  assert.equal(snapshots(), 1);
});

test('cph collect matches a PR commit whose long subject GitHub cut short', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const base = git(env, ['rev-parse', 'HEAD']);
  start(env, 'att_1', at(0), { base: { branch: 'main', sha: base } });
  end(env, 'att_1', at(30));

  // GitHub ends messageHeadline with "…" past about 70 characters and starts messageBody with the rest.
  const subject = 'Remove model functions nothing calls, and the tests that only exercise them (#935)';
  const prSha = 'd'.repeat(40);
  const url = 'https://github.com/acme/widgets/pull/9';
  env.setPrs([
    {
      number: 9,
      url,
      state: 'OPEN',
      mergedAt: null,
      mergeCommit: null,
      commits: [
        {
          oid: prSha,
          messageHeadline: `${subject.slice(0, 69)}…`,
          messageBody: `…${subject.slice(69)}\n\nDeleted the dead helpers.`,
        },
      ],
    },
  ]);

  // The SHA in the output is not the PR's (the branch was rewritten), so only the subject can match.
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(1), 'build it')
    .toolCall(at(2), 'toolu_1', 'Bash', { command: `git commit -m "${subject}"` })
    .toolResult(at(2), 'toolu_1', `[issue-42 0123abc] ${subject}\n 1 file changed\n`)
    .prLink(at(10), 9, url, 'acme/widgets')
    .write();

  await env.runCli(['collect']);
  assert.deepEqual(observed(env)['commits'], { harness: [prSha], hand: [], uncertain: true });
});

test('cph collect finds the PR through gh pr list and refreshes its state on each sweep', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const base = git(env, ['rev-parse', 'HEAD']);
  start(env, 'att_1', at(0), { base: { branch: 'main', sha: base } });
  end(env, 'att_1', at(30));

  const handSha = 'b'.repeat(40);
  const mergeSha = 'c'.repeat(40);
  const url = 'https://github.com/acme/widgets/pull/8';
  const commits = [{ oid: handSha, messageHeadline: 'hand fix', messageBody: '' }];
  env.setPrs([{ number: 8, url, state: 'OPEN', mergedAt: null, mergeCommit: null, commits }]);

  await env.runCli(['collect']);
  const first = observed(env);
  assert.deepEqual(first['pr'], { url, number: 8, state: 'open', mergedAt: null, mergeSha: null });
  // The PR's commit list is used, not the local branch (which has its own setup commit).
  assert.deepEqual(first['commits'], { harness: [], hand: [handSha], uncertain: false });

  const listCall = env.logs('gh').find((call) => call.argv[0] === 'pr' && call.argv[1] === 'list');
  assert.ok(listCall);
  assert.deepEqual(listCall.argv.slice(2, 6), ['--head', 'issue-42', '--state', 'all']);

  env.setPrs([
    { number: 8, url, state: 'MERGED', mergedAt: '2026-11-22T12:00:00Z', mergeCommit: { oid: mergeSha }, commits },
  ]);
  await env.runCli(['collect']);

  const snapshots = env.events().filter(
    (event) => event['type'] === 'attempt.observed' && event['attempt'] === 'att_1',
  );
  assert.equal(snapshots.length, 2, 'the refreshed PR state is a new snapshot');
  assert.deepEqual(snapshots.at(-1)?.['pr'], {
    url,
    number: 8,
    state: 'merged',
    mergedAt: '2026-11-22T12:00:00Z',
    mergeSha,
  });

  // Merged is Settled, so nothing more is collected.
  await env.runCli(['collect']);
  assert.equal(
    env.events().filter((event) => event['type'] === 'attempt.observed' && event['attempt'] === 'att_1').length,
    2,
  );
});

/** An Attempt on its own branch, ended, ready for commits and a transcript. */
function endedAttempt(env: TestEnv, patch: Record<string, unknown> = {}): string {
  const base = git(env, ['rev-parse', 'HEAD']);
  start(env, 'att_1', at(0), { base: { branch: 'main', sha: base }, ...patch });
  end(env, 'att_1', at(30));
  return base;
}

const gradeOf = (env: TestEnv): unknown => project(env.events() as StoredEvent[]).attempts[0]?.grade;

test('cph collect takes a quiet commit dated while the Harness ran git commit -q as its own', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  endedAttempt(env);

  // git dates a commit to the whole second, so it reads as earlier than the call that made it.
  const sha = commit(env, 'harness.txt', 'harness\n', 'add the widget', '2026-11-20T10:07:00Z');
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(1), 'build it')
    .toolCall('2026-11-20T10:07:00.400Z', 'toolu_1', 'Bash', { command: 'git commit -qF /tmp/message' })
    .toolResult('2026-11-20T10:07:01.200Z', 'toolu_1', '')
    .write();

  await env.runCli(['collect']);
  assert.deepEqual(observed(env)['commits'], { harness: [sha], hand: [], uncertain: false });
  assert.equal(gradeOf(env), 'clean');
});

/** A branch off `main` that has gained a commit since, and that commit. */
function movedMain(env: TestEnv, date: string): string {
  git(env, ['checkout', '-b', 'other-work']);
  const sha = commit(env, 'main.txt', 'main\n', 'someone else’s work on main', date);
  git(env, ['checkout', '-']);
  return sha;
}

function merge(env: TestEnv, ref: string, date: string): string {
  git(env, ['merge', '--no-ff', '--no-edit', ref], date);
  return git(env, ['rev-parse', 'HEAD']);
}

test('cph collect takes a quiet git -C commit and a merge the Harness ran as its own', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const main = movedMain(env, '2026-11-20T09:00:00Z');
  endedAttempt(env);

  const quiet = commit(env, 'harness.txt', 'harness\n', 'add the widget', '2026-11-20T10:07:00Z');
  const merged = merge(env, main, '2026-11-20T10:09:00Z');
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(1), 'build it')
    .toolCall(at(2), 'toolu_1', 'Bash', { command: `git -C "${env.worktree}" commit -qm "$(cat /tmp/message)"` })
    .toolResult(at(2), 'toolu_1', '')
    .toolCall(at(4), 'toolu_2', 'Bash', { command: `cd ${env.worktree} && git -c core.editor=true merge -q ${main}` })
    .toolResult(at(4), 'toolu_2', '')
    .write();

  await env.runCli(['collect']);
  const commits = observed(env)['commits'] as { harness: string[]; hand: string[]; uncertain: boolean };
  // The merged-in commit keeps its own earlier date, so the merge did not make it.
  assert.deepEqual(commits.harness.sort(), [quiet, merged].sort());
  assert.deepEqual(commits.hand, [main]);
  assert.equal(commits.uncertain, false);
});

test('cph collect counts a merge of the default branch that the Harness did not run as a Hand commit', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const main = movedMain(env, '2026-11-20T09:00:00Z');
  endedAttempt(env);

  const merged = merge(env, main, '2026-11-20T10:09:00Z');
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(1), 'build it')
    // Neither reads nor moves a commit, so its window is not one.
    .toolCall(at(4), 'toolu_1', 'Bash', { command: 'git merge-base HEAD main && git log --grep commit' })
    .toolResult(at(4), 'toolu_1', '')
    .write();

  await env.runCli(['collect']);
  const commits = observed(env)['commits'] as { harness: string[]; hand: string[] };
  assert.deepEqual(commits.harness, []);
  assert.deepEqual(commits.hand.sort(), [main, merged].sort());
});

test('cph collect takes a commit outside every call whose subject is in a commit command, but flags the split', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  endedAttempt(env);

  // The call was moved to the background, so its result came back before the commit was made.
  const sha = commit(env, 'harness.txt', 'harness\n', 'add the widget', '2026-11-20T10:12:00Z');
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(1), 'build it')
    .toolCall(at(2), 'toolu_1', 'Bash', { command: 'pnpm test && git commit -qm "add the widget"' })
    .toolResult(at(2), 'toolu_1', 'Command running in background with ID: abc\n')
    .write();

  await env.runCli(['collect']);
  assert.deepEqual(observed(env)['commits'], { harness: [sha], hand: [], uncertain: true });
});

test('cph collect leaves a commit the Harness did not make as a Hand commit, though its log shows it', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  endedAttempt(env);

  const sha = commit(env, 'hand.txt', 'hand\n', 'tidy up\n\nCo-Authored-By: Claude <noreply@anthropic.com>', '2026-11-20T10:12:00Z');
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(1), 'build it')
    .toolCall(at(2), 'toolu_1', 'Bash', { command: 'git commit -qm "add the widget"' })
    .toolResult(at(2), 'toolu_1', '')
    .toolCall(at(9), 'toolu_2', 'Bash', { command: 'git log --oneline -1' })
    .toolResult(at(9), 'toolu_2', `${sha.slice(0, 9)} tidy up\n`)
    // A call that never returned has no window to date a commit inside.
    .toolCall(at(6), 'toolu_3', 'Bash', { command: 'git commit -q --amend --no-edit' })
    .write();

  await env.runCli(['collect']);
  assert.deepEqual(observed(env)['commits'], { harness: [], hand: [sha], uncertain: false });
});

test('cph collect finds the commit call behind quoting and line breaks in git’s own options', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  endedAttempt(env);

  const quoted = commit(env, 'one.txt', 'one\n', 'add one', '2026-11-20T10:07:00Z');
  const joined = commit(env, 'two.txt', 'two\n', 'add two', '2026-11-20T10:09:00Z');
  const continued = commit(env, 'three.txt', 'three\n', 'add three', '2026-11-20T10:11:00Z');
  new SessionFixture(env.claudeConfig, env.worktree)
    .human(at(1), 'build it')
    .toolCall(at(2), 'toolu_1', 'Bash', {
      command: "git add -A && git -c user.name='A B' -c user.email=\"a@b.c\" commit -qF /tmp/message",
    })
    .toolResult(at(2), 'toolu_1', '')
    .toolCall(at(4), 'toolu_2', 'Bash', { command: 'git -C "$D"/sub -c user.name=A\\ B commit -qF /tmp/message' })
    .toolResult(at(4), 'toolu_2', '')
    .toolCall(at(6), 'toolu_3', 'Bash', { command: 'git \\\n  commit -qF /tmp/message' })
    .toolResult(at(6), 'toolu_3', '')
    .write();

  await env.runCli(['collect']);
  const commits = observed(env)['commits'] as { harness: string[]; hand: string[] };
  assert.deepEqual(commits.hand, []);
  assert.deepEqual(commits.harness.sort(), [quoted, joined, continued].sort());
});

test('cph collect takes a dsh-tui Attempt’s quiet commit as its own', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  endedAttempt(env, { route: FLASH, tier: 'flash-high' });

  const sha = commit(env, 'harness.txt', 'harness\n', 'add the widget', '2026-11-20T10:07:00Z');
  new DshSessionFixture(env.dshHome, env.worktree)
    .selection(at(1), 'deepseek-flash', 'high')
    .human(at(1), 'build it')
    .toolCall(at(2), 'bash', '{"command":"git commit -qm \\"$(cat /tmp/message)\\""}', '')
    .write();

  await env.runCli(['collect']);
  assert.deepEqual(observed(env)['commits'], { harness: [sha], hand: [], uncertain: false });
  assert.equal(gradeOf(env), 'clean');
});
