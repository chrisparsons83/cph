import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { project } from '../src/projection.js';
import type { StoredEvent } from '../src/store.js';
import { createTestEnv, type TestEnv, type UiServer } from './helpers/harness.js';

const DAY = 24 * 60 * 60 * 1000;
const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };

let seq = 0;
function ago(days: number): string {
  return new Date(Date.now() - days * DAY).toISOString();
}

function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_${seq}`, ts, type, ...body });
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A Project with one linked worktree per Ticket, each on its own branch with one commit past main. */
interface Fixture {
  env: TestEnv;
  /** The worktree path of each Ticket, by issue number. */
  worktrees: Map<number, string>;
  /** The branch tip of each Ticket's worktree, which its PR's head is unless a test says otherwise. */
  heads: Map<number, string>;
}

function setup(t: TestContext, issues: number[] = [42]): Fixture {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  git(env.worktree, 'checkout', '-q', 'main');
  const worktrees = new Map<number, string>();
  const heads = new Map<number, string>();
  for (const issue of issues) {
    const path = join(env.root, `wt-${issue}`);
    git(env.worktree, 'worktree', 'add', '-q', '-b', `issue-${issue}-work`, path, 'main');
    git(path, 'commit', '-q', '--allow-empty', '-m', `work on ${issue}`);
    worktrees.set(issue, path);
    heads.set(issue, git(path, 'rev-parse', 'HEAD'));
  }
  env.setRepos([
    { id: 'repo-1', displayName: 'widgets', gitRemoteIdentity: { canonicalKey: 'github.com/acme/widgets' }, path: env.worktree },
  ]);
  env.setWorktrees([
    { id: `repo-1::${env.worktree}`, path: env.worktree, branch: 'refs/heads/main', isMainWorktree: true },
    ...issues.map((issue) => ({
      id: `repo-1::${worktrees.get(issue)!}`,
      path: worktrees.get(issue)!,
      branch: `refs/heads/issue-${issue}-work`,
      isMainWorktree: false,
    })),
  ]);
  env.setPrs(
    issues.map((issue) => ({
      number: 500 + issue,
      url: `https://github.com/acme/widgets/pull/${500 + issue}`,
      state: 'MERGED',
      mergedAt: ago(0.5),
      mergeCommit: null,
      commits: [],
      headRefOid: heads.get(issue)!,
    })),
  );
  return { env, worktrees, heads };
}

/** An Attempt on `issue` in its worktree that ended as `reason`, its PR last seen in `prState`. */
function attempt(
  fixture: Fixture,
  issue: number,
  options: {
    id?: string;
    reason?: string | null;
    prState?: string | null;
    worktree?: string;
    branch?: string;
    repo?: string;
    startedDaysAgo?: number;
  } = {},
): string {
  const { env } = fixture;
  const id = options.id ?? `att_${issue}`;
  const startedAt = options.startedDaysAgo ?? 2;
  append(env, 'attempt.started', ago(startedAt), {
    attempt: id,
    ticket: { repo: options.repo ?? 'acme/widgets', issue, key: `${options.repo ?? 'acme/widgets'}#${issue}` },
    phase: 'build',
    kind: 'implement',
    spec: { title: `Ticket ${issue}`, bodySha256: 'x', issueUpdatedAt: ago(3) },
    worktree: options.worktree ?? fixture.worktrees.get(issue),
    branch: options.branch ?? `issue-${issue}-work`,
    route: SONNET,
    tier: 'sonnet-high',
    tags: [],
  });
  const reason = options.reason === undefined ? 'done' : options.reason;
  if (reason !== null) {
    append(env, 'attempt.ended', ago(startedAt - 0.1), { attempt: id, via: 'menu', reason, blame: null });
  }
  const prState = options.prState === undefined ? 'merged' : options.prState;
  if (prState !== null) {
    append(env, 'attempt.observed', ago(startedAt - 0.2), {
      attempt: id,
      transcripts: [],
      followUpTurns: 0,
      commits: { harness: [], hand: [], uncertain: false },
      pr: {
        number: 500 + issue,
        url: `https://github.com/acme/widgets/pull/${500 + issue}`,
        state: prState,
        mergedAt: prState === 'merged' ? ago(0.5) : null,
        mergeSha: null,
      },
    });
  }
  return id;
}

async function refresh(ui: UiServer): Promise<Record<string, unknown>> {
  const response = await ui.postJson('api/board/refresh', { repo: 'acme/widgets' });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as Record<string, unknown>;
}

function removals(env: TestEnv): Array<Record<string, unknown>> {
  return env.events().filter((event) => event['type'] === 'worktree.removed');
}

function orcaRemoves(env: TestEnv): string[][] {
  return env.logs('orca-ide').filter((call) => call.argv[0] === 'worktree' && call.argv[1] === 'rm').map((call) => call.argv);
}

function branches(env: TestEnv): string[] {
  return git(env.worktree, 'branch', '--format=%(refname:short)').split('\n');
}

test('a Refresh removes a merged, clean Ticket worktree once, with its branch', async (t) => {
  const fixture = setup(t);
  const { env } = fixture;
  const path = fixture.worktrees.get(42)!;
  attempt(fixture, 42);
  const ui = await env.startUi();

  await refresh(ui);

  assert.deepEqual(orcaRemoves(env), [['worktree', 'rm', '--worktree', `id:repo-1::${path}`, '--json']]);
  assert.equal(existsSync(path), false);
  assert.equal(branches(env).includes('issue-42-work'), false);
  const removed = removals(env);
  assert.equal(removed.length, 1);
  assert.deepEqual(
    { ...removed[0], v: undefined, id: undefined, ts: undefined },
    {
      v: undefined,
      id: undefined,
      ts: undefined,
      type: 'worktree.removed',
      repo: 'acme/widgets',
      issue: 42,
      attempt: 'att_42',
      trigger: 'merged',
      path,
      branch: 'issue-42-work',
      forced: false,
      branchDeleted: true,
      processes: [],
    },
  );

  await refresh(ui);

  assert.equal(orcaRemoves(env).length, 1, 'a second Refresh does nothing more');
  assert.equal(removals(env).length, 1);
});

test('escalated, abandoned and closed-unmerged Attempts keep their worktree for the next Attempt', async (t) => {
  const fixture = setup(t, [1, 2, 3]);
  const { env } = fixture;
  attempt(fixture, 1, { reason: 'escalated', prState: null });
  attempt(fixture, 2, { reason: 'abandoned', prState: null });
  attempt(fixture, 3, { prState: 'closed' });

  await refresh(await env.startUi());

  assert.deepEqual(orcaRemoves(env), []);
  assert.deepEqual(removals(env), []);
  for (const path of fixture.worktrees.values()) {
    assert.equal(existsSync(path), true);
  }
});

/** The reason each `worktree.kept` event gave, by issue, in the order they were written. */
function keptReasons(env: TestEnv): Array<[unknown, unknown]> {
  return env
    .events()
    .filter((event) => event['type'] === 'worktree.kept')
    .map((event) => [event['issue'], event['reason']]);
}

test('a worktree with anything in flight is kept until that ends, and the card says what is running', async (t) => {
  const fixture = setup(t, [1, 2, 3, 4]);
  const { env } = fixture;
  const path = (issue: number): string => fixture.worktrees.get(issue)!;
  // 1: a newer Attempt is running in the merged Ticket's worktree.
  attempt(fixture, 1, { id: 'att_1a', startedDaysAgo: 3 });
  attempt(fixture, 1, { id: 'att_1b', startedDaysAgo: 1, reason: null, prState: null });
  for (const issue of [2, 3, 4]) attempt(fixture, issue);
  append(env, 'review.started', ago(1), {
    review: 'rev_2',
    attempt: 'att_2',
    ticket: { repo: 'acme/widgets', issue: 2, key: 'acme/widgets#2' },
    worktree: path(2),
    route: SONNET,
    tier: 'sonnet-high',
  });
  append(env, 'session.started', ago(1), {
    session: 'ses_3',
    kind: 'grill',
    project: { repo: 'acme/widgets' },
    issue: 3,
    worktree: path(3),
    route: SONNET,
  });
  append(env, 'retro.started', ago(1), {
    retro: 'ret_4',
    attempt: 'att_4',
    project: { repo: 'acme/widgets' },
    issue: null,
    worktree: path(4),
    route: SONNET,
  });
  const ui = await env.startUi();

  const board = await refresh(ui);

  assert.deepEqual(
    removals(env).map((event) => event['issue']),
    [2],
    'the merged Review of 2 ends with its merge, so 2 goes at once',
  );
  assert.deepEqual(keptReasons(env), [
    [1, 'an Attempt is still running here'],
    [3, 'a Planning session is still running here'],
    [4, 'a Retro session is still running here'],
  ]);
  const kept = new Map(
    (board['tickets'] as Array<Record<string, unknown>>).map((card) => [card['issue'], card['worktreeKept']]),
  );
  assert.deepEqual([kept.get(1), kept.get(3), kept.get(4)], [
    'an Attempt is still running here',
    'a Planning session is still running here',
    'a Retro session is still running here',
  ]);

  await refresh(ui);

  assert.equal(keptReasons(env).length, 3, 'an unchanged reason is not written again');
  assert.deepEqual(
    env.events().filter((event) => event['type'] === 'session.ended' || event['type'] === 'retro.ended'),
    [],
    'a Refresh never ends a session',
  );
  assert.deepEqual(removals(env).map((event) => event['issue']), [2]);

  append(env, 'session.ended', ago(0.1), { session: 'ses_3', via: 'exit' });
  append(env, 'retro.ended', ago(0.1), { retro: 'ret_4', via: 'exit' });
  await refresh(ui);

  assert.deepEqual(
    removals(env).map((event) => event['issue']).sort(),
    [2, 3, 4],
    'each is removed once what ran in it ended; the running Attempt still holds 1',
  );
  const ticket = (await ui.getJson('api/ticket?repo=acme/widgets&issue=1')).body as Record<string, unknown>;
  assert.equal(ticket['worktreeKept'], 'an Attempt is still running here');
});

test('Remove anyway ends a Review and a Retro session running there before forcing the worktree out', async (t) => {
  const fixture = setup(t, [1]);
  const { env } = fixture;
  const path = fixture.worktrees.get(1)!;
  attempt(fixture, 1);
  append(env, 'review.started', ago(1), {
    review: 'rev_other',
    attempt: 'att_other',
    ticket: { repo: 'acme/widgets', issue: 1, key: 'acme/widgets#1' },
    worktree: path,
    route: SONNET,
    tier: 'sonnet-high',
  });
  append(env, 'retro.started', ago(1), {
    retro: 'ret_1',
    attempt: 'att_1',
    project: { repo: 'acme/widgets' },
    issue: null,
    worktree: path,
    route: SONNET,
  });
  const ui = await env.startUi();
  await refresh(ui);
  const ticket = (await ui.getJson('api/ticket?repo=acme/widgets&issue=1')).body as Record<string, unknown>;
  assert.equal(ticket['worktreeKept'], 'a Review and a Retro session are still running here');

  const response = await ui.postJson('api/worktree/remove', { repo: 'acme/widgets', issue: 1 });

  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(existsSync(path), false);
  const ends = (): unknown[][] =>
    env
      .events()
      .filter((event) => ['review.ended', 'retro.ended', 'worktree.removed'].includes(String(event['type'])))
      .map((event) => [event['type'], event['review'] ?? event['retro'] ?? event['forced'], event['via'] ?? null]);
  assert.deepEqual(ends(), [
    ['review.ended', 'rev_other', 'removed'],
    ['retro.ended', 'ret_1', 'removed'],
    ['worktree.removed', true, null],
  ]);
  const projectedEnds = (): unknown[][] => {
    const projection = project(env.events() as unknown as StoredEvent[]);
    return [
      ...projection.reviews.filter((review) => review.id === 'rev_other'),
      ...projection.recordedSessions.filter((retro) => retro.id === 'ret_1'),
    ].map((ended) => [ended.id, ended.open, ended.ended?.['via'] ?? null]);
  };
  assert.deepEqual(projectedEnds(), [
    ['rev_other', false, 'removed'],
    ['ret_1', false, 'removed'],
  ], 'the Review and the Retro session project as ended');

  // The Harnesses Orca killed may still get to write their own ends.
  const later = new Date(Date.now() + 1000).toISOString();
  append(env, 'review.ended', later, { review: 'rev_other', via: 'sighup', exitCode: null });
  append(env, 'retro.ended', later, { retro: 'ret_1', via: 'exit', exitCode: 0 });

  assert.deepEqual(projectedEnds(), [
    ['rev_other', false, 'removed'],
    ['ret_1', false, 'removed'],
  ], 'the first end is kept');
});

test('Remove anyway refuses while an Attempt is in flight there, ends nothing, and the board does not offer it', async (t) => {
  const fixture = setup(t, [1, 6, 7, 9]);
  const { env } = fixture;
  const path = (issue: number): string => fixture.worktrees.get(issue)!;
  env.setPrs([]);
  // 1: a merged Ticket whose worktree a newer Attempt and a grill are both running in.
  attempt(fixture, 1, { id: 'att_1a', startedDaysAgo: 3 });
  attempt(fixture, 1, { id: 'att_1b', startedDaysAgo: 1, reason: null, prState: null });
  session(env, 1, path(1), { id: 'ses_1', open: true });
  // 6: a closed issue whose worktree its own Attempt is still running in: it keeps its card.
  attempt(fixture, 6, { reason: null, prState: null });
  // 7: a closed issue whose worktree only a grill is running in.
  session(env, 7, path(7), { id: 'ses_7', open: true });
  // 9: a closed issue whose worktree another issue's Attempt is running in.
  session(env, 9, path(9), { id: 'ses_9' });
  attempt(fixture, 8, { worktree: path(9), reason: null, prState: null, startedDaysAgo: 1 });
  closeIssues(env, [6, 7, 9]);
  const ui = await env.startUi();

  const board = await refresh(ui);

  const cards = new Map(
    (board['tickets'] as Array<Record<string, unknown>>).map((card) => [card['issue'], [card['worktreeKept'], card['worktreeRemovable']]]),
  );
  assert.deepEqual(cards.get(1), ['an Attempt and a Planning session are still running here', false]);
  assert.deepEqual(cards.get(6), ['an Attempt is still running here', false]);
  assert.deepEqual(
    (board['keptWorktrees'] as Array<Record<string, unknown>>).map((row) => [row['issue'], row['reason'], row['removable']]),
    [
      [7, 'a Planning session is still running here', true],
      [9, 'an Attempt is still running here', false],
    ],
  );
  const before = env.events().length;

  for (const [issue, named] of [[1, 'att_1b'], [6, 'att_6'], [9, 'att_8']] as const) {
    const response = await ui.postJson('api/worktree/remove', { repo: 'acme/widgets', issue });

    assert.equal(response.status, 400, JSON.stringify(response.body));
    assert.match(JSON.stringify(response.body), new RegExp(`Attempt ${named} is in flight in `));
    assert.equal(existsSync(path(issue)), true);
  }
  assert.equal(env.events().length, before, 'nothing is ended and nothing is removed');
  assert.deepEqual(orcaRemoves(env), []);
});

test('the main worktree is never removed, even when an Attempt recorded it', async (t) => {
  const fixture = setup(t, []);
  const { env } = fixture;
  // Clean, on the branch it recorded, and level with its merged PR: only being the main worktree keeps it.
  env.setPrs([{ number: 542, state: 'MERGED', mergedAt: ago(0.5), commits: [], headRefOid: env.mainSha }]);
  attempt(fixture, 42, { worktree: env.worktree, branch: 'main' });

  await refresh(await env.startUi());

  assert.deepEqual(orcaRemoves(env), []);
  assert.deepEqual(removals(env), []);
});

test('a worktree with uncommitted changes or commits the PR lacks is kept, and the card says why', async (t) => {
  const fixture = setup(t, [1, 2]);
  const { env } = fixture;
  env.setClosedIssues([1, 2].map((number) => ({ number, title: `Ticket ${number}`, url: `https://github.com/acme/widgets/issues/${number}`, labels: [] })));
  writeFileSync(join(fixture.worktrees.get(1)!, 'notes.txt'), 'not committed\n');
  git(fixture.worktrees.get(2)!, 'commit', '-q', '--allow-empty', '-m', 'after the merge');
  attempt(fixture, 1);
  attempt(fixture, 2);
  const ui = await env.startUi();

  const board = await refresh(ui);
  await refresh(ui);

  assert.deepEqual(orcaRemoves(env), []);
  assert.deepEqual(removals(env), []);
  assert.equal(env.events().filter((event) => event['type'] === 'worktree.kept').length, 2, 'an unchanged reason is not written again');
  const cards = board['tickets'] as Array<Record<string, unknown>>;
  assert.deepEqual(
    cards
      .map((card) => [card['issue'], card['stage'], card['worktreeKept'], card['worktreeRemovedAt']])
      .sort(([left], [right]) => Number(left) - Number(right)),
    [
      [1, 'merged', 'uncommitted changes', null],
      [2, 'merged', "commits the PR doesn't have", null],
    ],
  );
  const detail = await ui.getJson('api/ticket?repo=acme/widgets&issue=2');
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal((detail.body as Record<string, unknown>)['worktreeKept'], "commits the PR doesn't have");
});

test('Remove anyway forces a kept worktree out, deletes its branch and records the removal', async (t) => {
  const fixture = setup(t, [1]);
  const { env } = fixture;
  const path = fixture.worktrees.get(1)!;
  writeFileSync(join(path, 'notes.txt'), 'not committed\n');
  attempt(fixture, 1);
  const ui = await env.startUi();

  const early = await ui.postJson('api/worktree/remove', { repo: 'acme/widgets', issue: 1 });
  assert.equal(early.status, 400, 'nothing has kept it yet');
  await refresh(ui);

  const response = await ui.postJson('api/worktree/remove', { repo: 'acme/widgets', issue: 1 });

  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(orcaRemoves(env), [['worktree', 'rm', '--worktree', `id:repo-1::${path}`, '--force', '--json']]);
  assert.equal(existsSync(path), false);
  assert.equal(branches(env).includes('issue-1-work'), false);
  assert.deepEqual(
    removals(env).map((event) => [event['issue'], event['forced'], event['branchDeleted']]),
    [[1, true, true]],
  );
  const detail = await ui.getJson('api/ticket?repo=acme/widgets&issue=1');
  const ticket = detail.body as Record<string, unknown>;
  assert.equal(ticket['worktreeKept'], null);
  assert.equal(ticket['worktreeRemovedAt'], removals(env)[0]!['ts']);
});

test('processes left running in a removed worktree are stopped, but never cph itself', async (t) => {
  const fixture = setup(t, [1]);
  const { env } = fixture;
  const path = fixture.worktrees.get(1)!;
  mkdirSync(join(path, 'web'));
  const polite = spawn('sleep', ['60'], { cwd: join(path, 'web'), stdio: 'ignore' });
  // Ignores SIGTERM, as a wedged dev server might; an ignored signal stays ignored across exec.
  const stubborn = spawn('sh', ['-c', 'trap "" TERM; exec sleep 60'], { cwd: path, stdio: 'ignore' });
  const exits = [polite, stubborn].map(
    (child) => new Promise<NodeJS.Signals | null>((resolve) => child.once('exit', (_code, signal) => resolve(signal))),
  );
  t.after(() => {
    polite.kill('SIGKILL');
    stubborn.kill('SIGKILL');
  });
  attempt(fixture, 1);
  // `cph ui --dev` started from the worktree must not stop itself.
  const ui = await env.startUi({ cwd: path });

  await refresh(ui);

  assert.deepEqual(await Promise.all(exits), ['SIGTERM', 'SIGKILL']);
  const stopped = removals(env)[0]!['processes'] as Array<{ pid: number; command: string }>;
  assert.deepEqual(
    stopped.map((entry) => entry.pid).sort(),
    [polite.pid, stubborn.pid].sort(),
  );
  assert.equal(stopped.find((entry) => entry.pid === polite.pid)?.command, 'sleep 60');
  assert.equal((await ui.getJson('api/board?repo=acme/widgets')).status, 200, 'cph ui is still answering');
});

test("refreshing one Project never touches another Project's worktrees", async (t) => {
  const fixture = setup(t, [1, 2]);
  const { env } = fixture;
  env.setRepos([
    { id: 'repo-1', displayName: 'widgets', gitRemoteIdentity: { canonicalKey: 'github.com/acme/widgets' }, path: env.worktree },
    { id: 'repo-2', displayName: 'gadgets', gitRemoteIdentity: { canonicalKey: 'github.com/acme/gadgets' }, path: env.worktree },
  ]);
  attempt(fixture, 1);
  attempt(fixture, 2, { repo: 'acme/gadgets' });

  await refresh(await env.startUi());

  assert.deepEqual(removals(env).map((event) => [event['repo'], event['issue']]), [['acme/widgets', 1]]);
  assert.equal(existsSync(fixture.worktrees.get(2)!), true);
});

test('a kept worktree removed outside cph clears its chip on the next Refresh', async (t) => {
  const fixture = setup(t, [1]);
  const { env } = fixture;
  const path = fixture.worktrees.get(1)!;
  writeFileSync(join(path, 'notes.txt'), 'not committed\n');
  attempt(fixture, 1);
  const ui = await env.startUi();
  await refresh(ui);

  git(env.worktree, 'worktree', 'remove', '--force', path);
  env.setWorktrees([{ id: `repo-1::${env.worktree}`, path: env.worktree, branch: 'refs/heads/main', isMainWorktree: true }]);
  await refresh(ui);

  assert.deepEqual(orcaRemoves(env), []);
  assert.deepEqual(
    removals(env).map((event) => [event['outside'], event['branchDeleted']]),
    [[true, false]],
    'the branch stays: whoever removed the worktree decides about it',
  );
  const ticket = (await ui.getJson('api/ticket?repo=acme/widgets&issue=1')).body as Record<string, unknown>;
  assert.equal(ticket['worktreeKept'], null);
});

test('a kept worktree Orca stops listing but whose folder remains keeps its chip, and nothing is stopped', async (t) => {
  const fixture = setup(t, [1]);
  const { env } = fixture;
  const path = fixture.worktrees.get(1)!;
  writeFileSync(join(path, 'notes.txt'), 'not committed\n');
  attempt(fixture, 1);
  const ui = await env.startUi();
  await refresh(ui);

  const sleeper = spawn('sleep', ['30'], { cwd: path, stdio: 'ignore' });
  t.after(() => sleeper.kill('SIGKILL'));
  env.setWorktrees([{ id: `repo-1::${env.worktree}`, path: env.worktree, branch: 'refs/heads/main', isMainWorktree: true }]);
  await refresh(ui);

  assert.deepEqual(removals(env), []);
  assert.equal(sleeper.exitCode, null);
  assert.equal(sleeper.signalCode, null);
  const ticket = (await ui.getJson('api/ticket?repo=acme/widgets&issue=1')).body as Record<string, unknown>;
  assert.equal(ticket['worktreeKept'], 'uncommitted changes');
});

test("a worktree on a detached HEAD still has its Attempt's branch checked and deleted", async (t) => {
  const fixture = setup(t, [1, 2]);
  const { env } = fixture;
  const [clean, ahead] = [fixture.worktrees.get(1)!, fixture.worktrees.get(2)!];
  git(clean, 'checkout', '-q', '--detach');
  git(ahead, 'commit', '-q', '--allow-empty', '-m', 'after the merge');
  git(ahead, 'checkout', '-q', '--detach', 'HEAD~1');
  env.setWorktrees([
    { id: `repo-1::${env.worktree}`, path: env.worktree, branch: 'refs/heads/main', isMainWorktree: true },
    { id: `repo-1::${clean}`, path: clean, branch: null, isMainWorktree: false },
    { id: `repo-1::${ahead}`, path: ahead, branch: null, isMainWorktree: false },
  ]);
  attempt(fixture, 1);
  attempt(fixture, 2);
  const ui = await env.startUi();

  await refresh(ui);

  assert.deepEqual(removals(env).map((event) => [event['issue'], event['branch'], event['branchDeleted']]), [
    [1, 'issue-1-work', true],
  ]);
  assert.equal(branches(env).includes('issue-1-work'), false);
  assert.equal(branches(env).includes('issue-2-work'), true);
  const ticket = (await ui.getJson('api/ticket?repo=acme/widgets&issue=2')).body as Record<string, unknown>;
  assert.equal(ticket['worktreeKept'], "commits the PR doesn't have");
});

test('a merged Ticket ends the open Review of its Attempt before its worktree is removed', async (t) => {
  const fixture = setup(t);
  const { env } = fixture;
  const path = fixture.worktrees.get(42)!;
  attempt(fixture, 42);
  append(env, 'review.started', ago(1), {
    review: 'rev_42',
    attempt: 'att_42',
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    worktree: path,
    route: SONNET,
    tier: 'sonnet-high',
  });

  await refresh(await env.startUi());

  const events = env.events();
  const ended = events.filter((event) => event['type'] === 'review.ended');
  assert.equal(ended.length, 1);
  assert.deepEqual(
    { review: ended[0]!['review'], via: ended[0]!['via'], exitCode: ended[0]!['exitCode'] },
    { review: 'rev_42', via: 'merged', exitCode: null },
  );
  const endedAt = events.indexOf(ended[0]!);
  const removedAt = events.findIndex((event) => event['type'] === 'worktree.removed');
  assert.ok(endedAt >= 0 && removedAt > endedAt, 'the Review ends before the worktree is removed');
  assert.equal(existsSync(path), false);
});

test("a Review's Harness exiting after its merge end does not change the Review's end or Grade", async (t) => {
  const fixture = setup(t);
  const { env } = fixture;
  attempt(fixture, 42);
  append(env, 'review.started', ago(1), {
    review: 'rev_42',
    attempt: 'att_42',
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    worktree: fixture.worktrees.get(42)!,
    route: SONNET,
    tier: 'sonnet-high',
  });
  const ui = await env.startUi();
  await refresh(ui);
  const reviewRun = async (): Promise<unknown> => {
    const detail = await ui.getJson('api/ticket?repo=acme/widgets&issue=42');
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    return (detail.body as { attempts: Array<{ reviewRun: unknown }> }).attempts[0]!.reviewRun;
  };
  const merged = await reviewRun();
  assert.equal((merged as { open: boolean }).open, false);

  append(env, 'review.ended', new Date(Date.now() + 1000).toISOString(), { review: 'rev_42', via: 'sighup', exitCode: null });
  await refresh(ui);

  assert.deepEqual(await reviewRun(), merged);
});

test('a merged Ticket with uncommitted changes ends its open Review, and its worktree is still kept', async (t) => {
  const fixture = setup(t);
  const { env } = fixture;
  const path = fixture.worktrees.get(42)!;
  writeFileSync(join(path, 'notes.txt'), 'not committed\n');
  attempt(fixture, 42);
  append(env, 'review.started', ago(1), {
    review: 'rev_42',
    attempt: 'att_42',
    ticket: { repo: 'acme/widgets', issue: 42, key: 'acme/widgets#42' },
    worktree: path,
    route: SONNET,
    tier: 'sonnet-high',
  });
  const ui = await env.startUi();

  await refresh(ui);

  assert.deepEqual(
    env.events().filter((event) => event['type'] === 'review.ended').map((event) => [event['review'], event['via']]),
    [['rev_42', 'merged']],
  );
  assert.deepEqual(orcaRemoves(env), []);
  assert.equal(existsSync(path), true);
  const ticket = (await ui.getJson('api/ticket?repo=acme/widgets&issue=42')).body as Record<string, unknown>;
  assert.equal(ticket['worktreeKept'], 'uncommitted changes');
});

test('two merged Tickets sharing a worktree both end their Reviews, and neither is kept for them', async (t) => {
  const fixture = setup(t, [1]);
  const { env } = fixture;
  const path = fixture.worktrees.get(1)!;
  writeFileSync(join(path, 'notes.txt'), 'not committed\n');
  for (const issue of [1, 2]) {
    attempt(fixture, issue, { worktree: path, branch: 'issue-1-work' });
    append(env, 'review.started', ago(1), {
      review: `rev_${issue}`,
      attempt: `att_${issue}`,
      ticket: { repo: 'acme/widgets', issue, key: `acme/widgets#${issue}` },
      worktree: path,
      route: SONNET,
      tier: 'sonnet-high',
    });
  }

  await refresh(await env.startUi());

  assert.deepEqual(keptReasons(env), [
    [1, 'uncommitted changes'],
    [2, 'uncommitted changes'],
  ]);
});

test("a merged Attempt's Review ends even when its worktree is already gone, or is the main one", async (t) => {
  const fixture = setup(t, [1]);
  const { env } = fixture;
  const gone = join(env.root, 'wt-gone');
  attempt(fixture, 1, { worktree: gone });
  attempt(fixture, 2, { worktree: env.worktree, branch: 'main' });
  for (const [issue, worktree] of [[1, gone], [2, env.worktree]] as const) {
    append(env, 'review.started', ago(1), {
      review: `rev_${issue}`,
      attempt: `att_${issue}`,
      ticket: { repo: 'acme/widgets', issue, key: `acme/widgets#${issue}` },
      worktree,
      route: SONNET,
      tier: 'sonnet-high',
    });
  }

  await refresh(await env.startUi());

  assert.deepEqual(
    env.events().filter((event) => event['type'] === 'review.ended').map((event) => [event['review'], event['via']]),
    [
      ['rev_1', 'merged'],
      ['rev_2', 'merged'],
    ],
  );
  assert.deepEqual(orcaRemoves(env), []);
});

test('a newer Attempt in flight in another worktree leaves the merged one alone', async (t) => {
  const fixture = setup(t, [1]);
  const { env } = fixture;
  attempt(fixture, 1);
  attempt(fixture, 1, { id: 'att_1b', reason: null, prState: null, startedDaysAgo: 0.2, worktree: join(env.root, 'wt-1b') });

  await refresh(await env.startUi());

  assert.deepEqual(orcaRemoves(env), []);
  assert.deepEqual(keptReasons(env), []);
});

/** Closes each issue on GitHub, as the batched issue read will report it. */
function closeIssues(env: TestEnv, numbers: number[], stateReason = 'COMPLETED'): void {
  env.setClosedIssues(
    numbers.map((number) => ({
      number,
      title: `Issue ${number}`,
      url: `https://github.com/acme/widgets/issues/${number}`,
      labels: [],
      state: 'CLOSED',
      stateReason,
    })),
  );
}

/** Points the default branch's remote-tracking ref at `sha`, as a fetch after a merge would. */
function fetchDefaultBranch(env: TestEnv, sha: string): void {
  git(env.worktree, 'update-ref', 'refs/remotes/origin/main', sha);
  git(env.worktree, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
}

/** A Planning session of `kind` on `issue` in `worktree`, ended unless `open`. */
function session(
  env: TestEnv,
  issue: number,
  worktree: string,
  options: { id?: string; kind?: string; open?: boolean; daysAgo?: number } = {},
): void {
  const id = options.id ?? `ses_${issue}`;
  const daysAgo = options.daysAgo ?? 2;
  append(env, 'session.started', ago(daysAgo), {
    session: id,
    kind: options.kind ?? 'grill',
    project: { repo: 'acme/widgets' },
    issue,
    worktree,
    route: SONNET,
  });
  if (options.open !== true) {
    append(env, 'session.ended', ago(daysAgo - 0.1), { session: id, via: 'exit' });
  }
}

test("a closed issue's worktree only a Planning session recorded is removed, with its branch", async (t) => {
  const fixture = setup(t, [7]);
  const { env } = fixture;
  const path = fixture.worktrees.get(7)!;
  env.setPrs([]);
  fetchDefaultBranch(env, fixture.heads.get(7)!);
  session(env, 7, path, { kind: 'wayfinder' });
  closeIssues(env, [7]);
  const ui = await env.startUi();

  await refresh(ui);

  assert.deepEqual(orcaRemoves(env), [['worktree', 'rm', '--worktree', `id:repo-1::${path}`, '--json']]);
  assert.equal(existsSync(path), false);
  assert.equal(branches(env).includes('issue-7-work'), false);
  const removed = removals(env);
  assert.deepEqual(
    removed.map((event) => [event['issue'], event['attempt'], event['trigger'], event['branch'], event['branchDeleted']]),
    [[7, null, 'closed', 'issue-7-work', true]],
  );
  env.setIssue({ number: 7, title: 'Issue 7', labels: [] });
  const ticket = (await ui.getJson('api/ticket?repo=acme/widgets&issue=7')).body as Record<string, unknown>;
  assert.equal(ticket['worktreeRemovedAt'], removed[0]!['ts']);

  await refresh(ui);
  assert.equal(orcaRemoves(env).length, 1, 'a second Refresh does nothing more');
});

test('closing an issue removes the worktree its closed-unmerged PR kept, completed or not planned alike', async (t) => {
  const fixture = setup(t, [1, 2, 3]);
  const { env } = fixture;
  fetchDefaultBranch(env, fixture.heads.get(1)!);
  git(env.worktree, 'update-ref', 'refs/remotes/origin/main', env.mainSha);
  // Level with the default branch, whatever their own PR became.
  for (const issue of [1, 2, 3]) git(fixture.worktrees.get(issue)!, 'reset', '-q', '--hard', env.mainSha);
  for (const issue of [1, 2, 3]) attempt(fixture, issue, { prState: 'closed' });
  env.setClosedIssues([
    { number: 1, title: 'Issue 1', url: '', labels: [], state: 'CLOSED', stateReason: 'COMPLETED' },
    { number: 2, title: 'Issue 2', url: '', labels: [], state: 'CLOSED', stateReason: 'NOT_PLANNED' },
  ]);
  env.setIssues([{ number: 3, title: 'Issue 3', url: '', labels: [] }]);
  const ui = await env.startUi();

  await refresh(ui);

  assert.deepEqual(
    removals(env).map((event) => [event['issue'], event['attempt'], event['trigger']]),
    [
      [1, 'att_1', 'closed'],
      [2, 'att_2', 'closed'],
    ],
  );
  assert.equal(existsSync(fixture.worktrees.get(3)!), true, 'a closed-unmerged PR on an open issue still keeps it');
});

test("a closed issue's worktree is kept for unmerged work, anything in flight, or another open issue", async (t) => {
  const fixture = setup(t, [1, 2, 3, 4, 5, 6]);
  const { env } = fixture;
  const path = (issue: number): string => fixture.worktrees.get(issue)!;
  env.setPrs([]);
  fetchDefaultBranch(env, env.mainSha);
  // 1: uncommitted changes, level with main otherwise.
  git(path(1), 'reset', '-q', '--hard', env.mainSha);
  writeFileSync(join(path(1), 'notes.txt'), 'not committed\n');
  session(env, 1, path(1));
  // 2: a commit on neither the default branch nor a merged PR.
  session(env, 2, path(2));
  // 3: an Attempt still running there.
  git(path(3), 'reset', '-q', '--hard', env.mainSha);
  attempt(fixture, 3, { reason: null, prState: null });
  // 4: a Planning session still running there.
  git(path(4), 'reset', '-q', '--hard', env.mainSha);
  session(env, 4, path(4), { open: true });
  // 5: shared with issue 6, which is still open.
  git(path(5), 'reset', '-q', '--hard', env.mainSha);
  session(env, 5, path(5));
  session(env, 6, path(5), { id: 'ses_6', daysAgo: 1 });
  closeIssues(env, [1, 2, 3, 4, 5]);
  env.setIssues([{ number: 6, title: 'Issue 6', url: '', labels: [] }]);
  const ui = await env.startUi();

  await refresh(ui);
  await refresh(ui);

  assert.deepEqual(orcaRemoves(env), []);
  assert.deepEqual(keptReasons(env).sort(([left], [right]) => Number(left) - Number(right)), [
    [1, 'uncommitted changes'],
    [2, 'commits on neither the default branch nor a merged PR'],
    [3, 'an Attempt is still running here'],
    [4, 'a Planning session is still running here'],
    [5, '#6 is still open'],
  ]);
  assert.ok(
    env.events().filter((event) => event['type'] === 'worktree.kept').every((event) => event['trigger'] === 'closed'),
  );
});

test("a closed issue's commits in a merged Linked PR are not lost, so its worktree goes", async (t) => {
  const fixture = setup(t, [8]);
  const { env } = fixture;
  fetchDefaultBranch(env, env.mainSha);
  env.setPrs([{ number: 900, url: 'https://github.com/acme/widgets/pull/900', state: 'MERGED', headRefOid: fixture.heads.get(8)! }]);
  session(env, 8, fixture.worktrees.get(8)!);
  env.setClosedIssues([
    {
      number: 8,
      title: 'Issue 8',
      url: '',
      labels: [],
      state: 'CLOSED',
      closedByPullRequestsReferences: [{ number: 900, url: 'https://github.com/acme/widgets/pull/900' }],
    },
  ]);

  await refresh(await env.startUi());

  assert.deepEqual(removals(env).map((event) => event['issue']), [8]);
});

test('closing an issue ends the open Review of its Attempt, then cleans up its worktree', async (t) => {
  const fixture = setup(t, [9]);
  const { env } = fixture;
  const path = fixture.worktrees.get(9)!;
  fetchDefaultBranch(env, fixture.heads.get(9)!);
  env.setPrs([{ number: 509, url: 'https://github.com/acme/widgets/pull/509', state: 'OPEN', mergedAt: null, commits: [], headRefOid: fixture.heads.get(9)! }]);
  attempt(fixture, 9, { prState: 'open' });
  append(env, 'review.started', ago(1), {
    review: 'rev_9',
    attempt: 'att_9',
    ticket: { repo: 'acme/widgets', issue: 9, key: 'acme/widgets#9' },
    worktree: path,
    route: SONNET,
    tier: 'sonnet-high',
  });
  closeIssues(env, [9], 'NOT_PLANNED');

  await refresh(await env.startUi());

  const events = env.events();
  const ended = events.filter((event) => event['type'] === 'review.ended');
  assert.deepEqual(ended.map((event) => [event['review'], event['via']]), [['rev_9', 'closed']]);
  const removedAt = events.findIndex((event) => event['type'] === 'worktree.removed');
  assert.ok(removedAt > events.indexOf(ended[0]!), 'the Review ends before the worktree is removed');
  assert.equal(existsSync(path), false);
});

test('issue states are read in one batched call per Refresh', async (t) => {
  const fixture = setup(t, [1, 2, 3]);
  const { env } = fixture;
  env.setPrs([]);
  for (const issue of [1, 2, 3]) session(env, issue, fixture.worktrees.get(issue)!, { id: `ses_${issue}` });
  closeIssues(env, [2]);
  env.setIssues([1, 3].map((number) => ({ number, title: `Issue ${number}`, url: '', labels: [] })));

  await refresh(await env.startUi());

  const states = env
    .logs('gh')
    .filter((call) => call.argv[0] === 'api' && /issue1: .*issue2: .*issue3: /.test(String(call.argv.at(-1))));
  assert.equal(states.length, 1);
});

test('old worktree events, written with an Attempt and no trigger, still project as before', async (t) => {
  const fixture = setup(t, [1, 2]);
  const { env } = fixture;
  attempt(fixture, 1);
  attempt(fixture, 2);
  append(env, 'worktree.kept', ago(0.3), {
    repo: 'acme/widgets', issue: 1, attempt: 'att_1', path: fixture.worktrees.get(1)!, branch: 'issue-1-work', reason: 'uncommitted changes',
  });
  append(env, 'worktree.removed', ago(0.3), {
    repo: 'acme/widgets', issue: 2, attempt: 'att_2', path: fixture.worktrees.get(2)!, branch: 'issue-2-work', forced: false, branchDeleted: true, processes: [],
  });
  env.setWorktrees([]);
  const ui = await env.startUi();

  const board = (await ui.getJson('api/board?repo=acme/widgets')).body as { tickets: Array<Record<string, unknown>> };

  const card = (issue: number) => board.tickets.find((ticket) => ticket['issue'] === issue)!;
  assert.equal(card(1)['worktreeKept'], 'uncommitted changes');
  assert.equal(card(2)['worktreeRemovedAt'], removals(env)[0]!['ts']);
});

test("a closed issue's kept worktree shows on the board with its reason, and Remove anyway forces it out", async (t) => {
  const fixture = setup(t, [5]);
  const { env } = fixture;
  const path = fixture.worktrees.get(5)!;
  env.setPrs([]);
  fetchDefaultBranch(env, env.mainSha);
  session(env, 5, path, { kind: 'diagnose' });
  closeIssues(env, [5]);
  const ui = await env.startUi();

  const board = await refresh(ui);

  assert.deepEqual(board['keptWorktrees'], [
    {
      issue: 5,
      title: 'Issue 5',
      url: 'https://github.com/acme/widgets/issues/5',
      reason: 'commits on neither the default branch nor a merged PR',
      removable: true,
    },
  ]);
  assert.equal((board['tickets'] as unknown[]).length, 0, 'a closed issue gets no card');

  const response = await ui.postJson('api/worktree/remove', { repo: 'acme/widgets', issue: 5 });

  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(orcaRemoves(env), [['worktree', 'rm', '--worktree', `id:repo-1::${path}`, '--force', '--json']]);
  assert.equal(branches(env).includes('issue-5-work'), false);
  assert.deepEqual(
    removals(env).map((event) => [event['issue'], event['attempt'], event['trigger'], event['forced']]),
    [[5, null, 'closed', true]],
  );
  const after = (await ui.getJson('api/board?repo=acme/widgets')).body as Record<string, unknown>;
  assert.deepEqual(after['keptWorktrees'], [], 'a removed worktree shows nothing');
});

test('Remove anyway ends a Planning session still running in the kept worktree, then forces it out', async (t) => {
  const fixture = setup(t, [5]);
  const { env } = fixture;
  const path = fixture.worktrees.get(5)!;
  env.setPrs([]);
  session(env, 5, path, { id: 'ses_5', open: true });
  closeIssues(env, [5]);
  const ui = await env.startUi();
  await refresh(ui);
  assert.deepEqual(keptReasons(env), [[5, 'a Planning session is still running here']]);

  const response = await ui.postJson('api/worktree/remove', { repo: 'acme/widgets', issue: 5 });

  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(existsSync(path), false);
  const after = env
    .events()
    .filter((event) => event['type'] === 'session.ended' || event['type'] === 'worktree.removed')
    .map((event) => [event['type'], event['session'] ?? event['forced'], event['via'] ?? null, event['exitCode'] ?? null]);
  assert.deepEqual(after, [
    ['session.ended', 'ses_5', 'removed', null],
    ['worktree.removed', true, null, null],
  ]);
  const endedAt = async (): Promise<unknown> => {
    const detail = await ui.getJson('api/ticket?repo=acme/widgets&issue=5');
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    const { planning } = detail.body as { planning: Array<{ id: string; endedAt: string | null }> };
    assert.deepEqual(planning.map((entry) => entry.id), ['ses_5']);
    return planning[0]!.endedAt;
  };
  const ended = await endedAt();
  assert.equal(ended, env.events().find((event) => event['type'] === 'session.ended')!['ts'], 'the session projects as ended');

  // The Harness Orca killed may still get to write its own end.
  append(env, 'session.ended', new Date(Date.now() + 1000).toISOString(), { session: 'ses_5', via: 'sighup', exitCode: null });

  assert.equal(await endedAt(), ended);
});

test("Remove anyway on a closed issue's kept worktree with a closed-unmerged Attempt records the closed trigger", async (t) => {
  const fixture = setup(t, [4]);
  const { env } = fixture;
  fetchDefaultBranch(env, env.mainSha);
  attempt(fixture, 4, { prState: 'closed' });
  env.setPrs([{ number: 504, url: 'https://github.com/acme/widgets/pull/504', state: 'CLOSED', headRefOid: fixture.heads.get(4)! }]);
  closeIssues(env, [4]);
  const ui = await env.startUi();

  await refresh(ui);
  assert.deepEqual(keptReasons(env), [[4, 'commits on neither the default branch nor a merged PR']]);

  const response = await ui.postJson('api/worktree/remove', { repo: 'acme/widgets', issue: 4 });

  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(
    removals(env).map((event) => [event['issue'], event['attempt'], event['trigger'], event['forced']]),
    [[4, 'att_4', 'closed', true]],
  );
});
