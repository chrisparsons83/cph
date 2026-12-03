import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { SessionFixture } from './helpers/claude-transcript.js';
import { createTestEnv, type StubCall, type TestEnv, type UiServer } from './helpers/harness.js';

const DAY = 24 * 60 * 60 * 1000;
const SONNET = { harness: 'claude-code', harnessVersion: '2.1.328', model: 'claude-sonnet-5-5', effort: 'high' };

let seq = 0;
function ago(days: number): string {
  return new Date(Date.now() - days * DAY).toISOString();
}

function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_n${seq}`, ts, type, ...body });
}

/** An Attempt on acme/widgets, escalated (Grade v1 failed) unless `reason` says otherwise. */
function attempt(
  env: TestEnv,
  id: string,
  issue: number,
  end: { reason?: string; blame?: string | null } = {},
  startPatch: Record<string, unknown> = {},
): void {
  append(env, 'attempt.started', ago(3), {
    attempt: id,
    ticket: { repo: 'acme/widgets', issue, key: `acme/widgets#${issue}` },
    phase: 'build',
    kind: 'implement',
    spec: { title: `Ticket ${issue}`, bodySha256: 'x', issueUpdatedAt: ago(4) },
    worktree: `${env.worktree}-${id}`,
    branch: `issue-${issue}`,
    route: SONNET,
    tier: 'sonnet-high',
    ladderVersion: 1,
    router: { size: 'M', verifiable: false, source: 'label', pick: { tier: 'sonnet-high', route: SONNET } },
    tags: [],
    prevAttempt: null,
    escalation: null,
    ...startPatch,
  });
  append(env, 'attempt.ended', ago(2.9), {
    attempt: id,
    via: 'menu',
    reason: end.reason ?? 'escalated',
    blame: end.blame ?? null,
  });
}

function verdict(env: TestEnv, id: string, run: string, patch: Record<string, unknown> = {}): void {
  append(env, 'grader.verdict', ago(1), {
    attempt: id,
    run,
    grade: 'assisted',
    blame: 'none',
    reason: 'the human rescued it',
    confidence: 'high',
    promptVersion: 1,
    transcriptSha256: 'a'.repeat(64),
    ...patch,
  });
}

/** One open issue per number, so the board lists their Tickets. */
function addIssues(env: TestEnv, ...numbers: number[]): void {
  env.setIssues(
    numbers.map((number) => ({
      number,
      title: `Ticket ${number}`,
      url: `https://github.com/acme/widgets/issues/${number}`,
      labels: [{ name: 'ready-for-agent' }],
      parent: null,
      blockedBy: { nodes: [], totalCount: 0 },
    })),
  );
}

async function ui(t: TestContext, env: TestEnv): Promise<UiServer> {
  const server = await env.startUi();
  t.after(() => server.stop());
  return server;
}

function setup(t: TestContext): TestEnv {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  return env;
}

interface NeedsReport {
  disagreements: Array<{ attempt: string; run: string; grade: string; gradeReason: string; graderGrade: string; graderReason: string }>;
  retroCandidates: Array<{ attempt: string; inferred: boolean; graderReason: string | null }>;
  grader: { compared: number; agreed: number };
  tiers: Array<{ name: string; failed: number; assisted: number }>;
}

async function report(server: UiServer, days = 7): Promise<NeedsReport> {
  const response = await server.getJson(`api/report?days=${days}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as NeedsReport;
}

interface Flags {
  needsYou: { graderDisagreement: boolean; retroCandidate: boolean };
}

async function boardFlags(server: UiServer, issue: number): Promise<Flags['needsYou']> {
  const response = await server.getJson('api/board?repo=acme/widgets');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const ticket = (response.body as { tickets: Array<Flags & { issue: number }> }).tickets.find((entry) => entry.issue === issue);
  assert.ok(ticket, `the board lists #${issue}`);
  return ticket.needsYou;
}

test('a Grade ruling clears the disagreement and its board chip, and never changes the Grade', async (t) => {
  const env = setup(t);
  addIssues(env, 1);
  attempt(env, 'att_a', 1);
  verdict(env, 'att_a', 'run_1');
  const server = await ui(t, env);

  const before = await report(server);
  assert.deepEqual(
    before.disagreements.map(({ attempt: id, run, grade, gradeReason, graderGrade, graderReason }) => ({ id, run, grade, gradeReason, graderGrade, graderReason })),
    [{ id: 'att_a', run: 'run_1', grade: 'failed', gradeReason: 'escalated', graderGrade: 'assisted', graderReason: 'the human rescued it' }],
  );
  assert.equal((await boardFlags(server, 1)).graderDisagreement, true);

  const ruled = await server.postJson('api/ruling', { attempt: 'att_a', run: 'run_1', right: 'grader' });
  assert.equal(ruled.status, 200, JSON.stringify(ruled.body));

  const [ruling] = env.events().filter((event) => event['type'] === 'grade.ruled');
  assert.deepEqual(
    { attempt: ruling?.['attempt'], run: ruling?.['run'], right: ruling?.['right'], grade: ruling?.['grade'], graderGrade: ruling?.['graderGrade'], promptVersion: ruling?.['promptVersion'] },
    { attempt: 'att_a', run: 'run_1', right: 'grader', grade: 'failed', graderGrade: 'assisted', promptVersion: 1 },
  );
  const after = await report(server);
  assert.deepEqual(after.disagreements, []);
  // The Grade the Report counts is still Grade v1's, and the grader still disagreed.
  assert.equal(after.tiers.find((tier) => tier.name === 'sonnet-high')?.failed, 1);
  assert.equal(after.tiers.find((tier) => tier.name === 'sonnet-high')?.assisted, 0);
  assert.deepEqual([after.grader.compared, after.grader.agreed], [1, 0]);
  assert.equal((await boardFlags(server, 1)).graderDisagreement, false);
});

test('a ruling belongs to the verdict it judged: a new verdict that still disagrees brings the line back', async (t) => {
  const env = setup(t);
  attempt(env, 'att_a', 1);
  verdict(env, 'att_a', 'run_1');
  const server = await ui(t, env);
  assert.equal((await server.postJson('api/ruling', { attempt: 'att_a', run: 'run_1', right: 'v1' })).status, 200);

  verdict(env, 'att_a', 'run_2', { reason: 'still rescued' });

  assert.deepEqual((await report(server)).disagreements.map((item) => [item.attempt, item.run]), [['att_a', 'run_2']]);
});

test('a ruling is refused for a verdict that is gone, already ruled or not a disagreement', async (t) => {
  const env = setup(t);
  attempt(env, 'att_a', 1);
  verdict(env, 'att_a', 'run_2');
  attempt(env, 'att_agreed', 2);
  verdict(env, 'att_agreed', 'run_2', { grade: 'failed' });
  const server = await ui(t, env);

  for (const body of [
    { attempt: 'att_a', run: 'run_1', right: 'v1' },
    { attempt: 'att_a', run: 'run_2', right: 'both' },
    { attempt: 'att_agreed', run: 'run_2', right: 'v1' },
    { attempt: 'att_nobody', run: 'run_2', right: 'v1' },
  ]) {
    assert.equal((await server.postJson('api/ruling', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await server.postJson('api/ruling', { attempt: 'att_a', run: 'run_2', right: 'v1' })).status, 200);
  assert.equal((await server.postJson('api/ruling', { attempt: 'att_a', run: 'run_2', right: 'grader' })).status, 400);
  assert.equal(env.events().filter((event) => event['type'] === 'grade.ruled').length, 1);
});

test('Grade v1\'s reason names the hand commits and the follow-up turns against the clean limit', async (t) => {
  const env = setup(t);
  const done = (id: string, issue: number, followUpTurns: number, hand: number, graderGrade: string): void => {
    attempt(env, id, issue, { reason: 'done' });
    append(env, 'attempt.observed', ago(2), {
      attempt: id,
      transcripts: [{ path: `/transcripts/${id}.jsonl`, sha256: 'x', subagent: false }],
      followUpTurns,
      commits: { harness: [], hand: Array.from({ length: hand }, (_, index) => ({ sha: `h${index}` })), uncertain: false },
      pr: { number: 1, url: 'https://github.com/acme/widgets/pull/1', state: 'merged', mergedAt: ago(2), mergeSha: null },
    });
    verdict(env, id, 'run_1', { grade: graderGrade });
  };
  done('att_clean', 1, 1, 0, 'assisted');
  done('att_turns', 2, 3, 0, 'clean');
  done('att_hand', 3, 0, 2, 'clean');
  const server = await ui(t, env);

  const reasons = Object.fromEntries((await report(server)).disagreements.map((item) => [item.attempt, item.gradeReason]));

  assert.deepEqual(reasons, {
    att_clean: 'no hand commits, 1 follow-up turn',
    att_turns: 'no hand commits, 3 follow-up turns (clean allows 2)',
    att_hand: '2 hand commits, 0 follow-up turns',
  });
});

test('Skip clears a Retro candidate and its board chip for good, in every window', async (t) => {
  const env = setup(t);
  addIssues(env, 1);
  attempt(env, 'att_a', 1, { blame: 'environment' });
  const server = await ui(t, env);
  assert.deepEqual((await report(server)).retroCandidates.map((item) => item.attempt), ['att_a']);
  assert.equal((await boardFlags(server, 1)).retroCandidate, true);

  const skipped = await server.postJson('api/retro/skip', { attempt: 'att_a' });
  assert.equal(skipped.status, 200, JSON.stringify(skipped.body));

  assert.deepEqual(env.events().filter((event) => event['type'] === 'retro.skipped').map((event) => event['attempt']), ['att_a']);
  assert.deepEqual((await report(server)).retroCandidates, []);
  assert.deepEqual((await report(server, 90)).retroCandidates, []);
  assert.equal((await boardFlags(server, 1)).retroCandidate, false);
});

test('disagreement and retro lines stay listed after their Attempt falls out of the window', async (t) => {
  const env = setup(t);
  // Started three days ago, so outside a one-day window.
  attempt(env, 'att_a', 1, { blame: 'environment' });
  verdict(env, 'att_a', 'run_1');
  const server = await ui(t, env);

  const narrow = await report(server, 1);

  assert.deepEqual(narrow.disagreements.map((item) => item.attempt), ['att_a']);
  assert.deepEqual(narrow.retroCandidates.map((item) => item.attempt), ['att_a']);
});

test('Skip is refused for an Attempt that is no Retro candidate, or no longer one', async (t) => {
  const env = setup(t);
  attempt(env, 'att_a', 1, { blame: 'environment' });
  attempt(env, 'att_spec', 2, { blame: 'spec' });
  const server = await ui(t, env);

  for (const id of ['att_spec', 'att_nobody']) {
    assert.equal((await server.postJson('api/retro/skip', { attempt: id })).status, 400, id);
  }
  assert.equal((await server.postJson('api/retro/skip', { attempt: 'att_a' })).status, 200);
  assert.equal((await server.postJson('api/retro/skip', { attempt: 'att_a' })).status, 400);
  assert.equal(env.events().filter((event) => event['type'] === 'retro.skipped').length, 1);
});

const PLANNING = { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' };

function addProject(env: TestEnv): void {
  env.setRepos([
    { id: 'repo-1', path: env.worktree, displayName: 'widgets', gitRemoteIdentity: { canonicalKey: 'github.com/acme/widgets' } },
  ]);
}

function orcaCalls(env: TestEnv, command: string, sub: string): StubCall[] {
  return env.logs('orca-ide').filter((call) => call.argv[0] === command && call.argv[1] === sub);
}

/** A snapshot of an escalated Attempt or a Review, listing its transcripts. */
function observe(env: TestEnv, type: 'attempt' | 'review', id: string, paths: string[]): void {
  append(env, `${type}.observed`, ago(2), {
    [type]: id,
    transcripts: paths.map((path) => ({ path, sha256: 'x', subagent: false })),
    followUpTurns: 0,
    commits: { harness: [], hand: [], uncertain: false },
    pr: null,
  });
}

/** The prompt `Start retro` sends, once the launch has been asked for. */
async function startRetro(t: TestContext, env: TestEnv, id: string): Promise<string> {
  const server = await ui(t, env);
  const launched = await server.postJson('api/retro', { attempt: id });
  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  return (launched.body as { prompt: string }).prompt;
}

test('Start retro launches /retro with the Attempt and Review transcripts, in a fresh worktree on the Planning Route', async (t) => {
  const env = setup(t);
  addProject(env);
  attempt(env, 'att_a', 7);
  observe(env, 'attempt', 'att_a', ['/transcripts/a.jsonl', '/my transcripts/b.jsonl']);
  append(env, 'review.started', ago(2.5), {
    review: 'rev_a',
    attempt: 'att_a',
    ticket: { repo: 'acme/widgets', issue: 7, key: 'acme/widgets#7' },
    worktree: `${env.worktree}-review`,
    route: SONNET,
    tier: 'sonnet-high',
  });
  append(env, 'review.ended', ago(2.4), { review: 'rev_a', via: 'exit' });
  observe(env, 'review', 'rev_a', ['/transcripts/review.jsonl']);
  // Settled work is not swept again, so the fixtures' transcript lists stand.
  verdict(env, 'att_a', 'run_1', { blame: 'environment', reason: 'the test runner hung' });
  append(env, 'attempt.annotated', ago(0.5), { attempt: 'att_a', note: 'port 4747 was taken' });

  const prompt = await startRetro(t, env, 'att_a');

  assert.equal(
    prompt,
    [
      '/retro acme/widgets#7, Attempt att_a',
      'Why: environment Blame (inferred). Grader: "the test runner hung". My Blame note: "port 4747 was taken"',
      'Attempt transcripts: /transcripts/a.jsonl "/my transcripts/b.jsonl"',
      'Review transcripts: /transcripts/review.jsonl',
    ].join('\n'),
  );
  const [create] = orcaCalls(env, 'worktree', 'create');
  assert.ok(create, 'a worktree was created');
  assert.deepEqual(create.argv.slice(0, 7), ['worktree', 'create', '--repo', 'id:repo-1', '--activate', '--no-parent', '--name']);
  assert.match(create.argv[7] ?? '', /^retro-7-/);
  assert.ok(!create.argv.includes('--issue'), 'the worktree is not the Ticket\'s');
  assert.ok(!create.argv.includes('--agent'), 'the agent starts only once its record is written');
  assert.deepEqual(orcaCalls(env, 'agent', 'launch').map((call) => call.argv), [
    ['agent', 'launch', '--agent', 'claude', '--worktree', `path:${env.worktree}`, '--surface', 'terminal', '--prompt', prompt, '--focus'],
  ]);
  const [pending] = env.readPendingLaunches();
  assert.equal(pending?.['kind'], 'retro');
  assert.equal(pending?.['attempt'], 'att_a');
  assert.deepEqual(pending?.['route'], PLANNING);
});

test('a retro prompt for my own Blame leaves out what there is none of', async (t) => {
  const env = setup(t);
  addProject(env);
  attempt(env, 'att_a', 7, { blame: 'environment' });
  observe(env, 'attempt', 'att_a', ['/transcripts/a.jsonl']);

  assert.equal(
    await startRetro(t, env, 'att_a'),
    ['/retro acme/widgets#7, Attempt att_a', 'Why: environment Blame (mine).', 'Attempt transcripts: /transcripts/a.jsonl'].join('\n'),
  );
});

test('Start retro is refused in a Project with no commits, before Orca is called or any record written', async (t) => {
  const env = setup(t);
  const unborn = join(env.root, 'unborn');
  mkdirSync(unborn);
  execFileSync('git', ['init', '-b', 'main'], { cwd: unborn, stdio: 'ignore' });
  env.setRepos([
    { id: 'repo-1', path: unborn, displayName: 'widgets', gitRemoteIdentity: { canonicalKey: 'github.com/acme/widgets' } },
  ]);
  attempt(env, 'att_a', 7, { blame: 'environment' });
  const server = await ui(t, env);

  const refused = await server.postJson('api/retro', { attempt: 'att_a' });

  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /acme\/widgets has no commits yet: push a first commit, then retry\./);
  assert.deepEqual(orcaCalls(env, 'worktree', 'create'), []);
  assert.deepEqual(orcaCalls(env, 'agent', 'launch'), []);
  assert.deepEqual(env.readPendingLaunches(), []);
});

test('Start retro replaces a record that has waited too long for its tab', async (t) => {
  const env = setup(t);
  addProject(env);
  attempt(env, 'att_a', 7, { blame: 'environment' });
  const server = await ui(t, env);
  assert.equal((await server.postJson('api/retro', { attempt: 'att_a' })).status, 200);
  const [file] = readdirSync(env.pendingDir);
  assert.ok(file, 'the launch left its record');
  const path = join(env.pendingDir, file);
  const stranded = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...stranded, ts: new Date(Date.now() - 6 * 60 * 1000).toISOString() }));

  const again = await server.postJson('api/retro', { attempt: 'att_a' });

  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(orcaCalls(env, 'worktree', 'create').length, 2);
  const waiting = env.readPendingLaunches();
  assert.equal(waiting.length, 1);
  assert.notEqual(waiting[0]?.['id'], stranded['id']);
});

test('a second Start retro is refused while the first waits for its tab, and for an Attempt that is no candidate', async (t) => {
  const env = setup(t);
  addProject(env);
  attempt(env, 'att_a', 7, { blame: 'environment' });
  attempt(env, 'att_spec', 8, { blame: 'spec' });
  const server = await ui(t, env);
  assert.equal((await server.postJson('api/retro', { attempt: 'att_a' })).status, 200);

  for (const id of ['att_a', 'att_spec', 'att_nobody']) {
    assert.equal((await server.postJson('api/retro', { attempt: id })).status, 400, id);
  }
  assert.equal(orcaCalls(env, 'worktree', 'create').length, 1);
  assert.equal(env.readPendingLaunches().length, 1);
  // The line stays until the Retro session actually starts.
  assert.deepEqual((await report(server)).retroCandidates.map((item) => item.attempt), ['att_a']);
});

test('the wrapper runs a Retro session that clears the line for good, as neither an Attempt nor a Planning session', async (t) => {
  const env = setup(t);
  addProject(env);
  addIssues(env, 7);
  env.setWorktree({ linkedIssue: null });
  attempt(env, 'att_a', 7, { blame: 'environment' });
  const prompt = await startRetro(t, env, 'att_a');

  const result = await env.runWrapper({ args: ['--prefill', prompt], endMenuKeys: [] });

  assert.equal(result.code, 0, result.output);
  assert.doesNotMatch(result.output, /\[d\]one/);
  const retros = env.events().filter((event) => String(event['type']).startsWith('retro.'));
  assert.deepEqual(retros.map((event) => event['type']), ['retro.started', 'retro.ended', 'retro.observed']);
  const [started] = retros;
  assert.equal(started?.['attempt'], 'att_a');
  assert.equal(started?.['issue'], 7);
  assert.deepEqual(started?.['project'], { repo: 'acme/widgets' });
  assert.deepEqual(env.events().filter((event) => String(event['type']).startsWith('session.')), []);
  assert.equal(env.events().filter((event) => event['type'] === 'attempt.started').length, 1);
  assert.deepEqual(env.readPendingLaunches(), [], 'the Retro session consumed its record');

  const server = await ui(t, env);
  assert.deepEqual((await report(server)).retroCandidates, []);
  assert.deepEqual((await report(server, 90)).retroCandidates, []);
  assert.equal((await boardFlags(server, 7)).retroCandidate, false);
  assert.equal((await server.postJson('api/retro', { attempt: 'att_a' })).status, 400);
});

test('a Retro session\'s usage has its own Report line and is never Planning, Ticket or Map cost', async (t) => {
  const env = setup(t);
  attempt(env, 'att_a', 7, { blame: 'environment' });
  const worktree = `${env.worktree}-retro`;
  append(env, 'retro.started', ago(1), {
    retro: 'ret_1',
    attempt: 'att_a',
    project: { repo: 'acme/widgets' },
    issue: 7,
    worktree,
    launch: { via: 'orca-wrapper', orcaWorktreeId: 'wt-test', sessionId: 'claude-ret-1', claudeConfigDir: env.claudeConfig },
    route: { ...PLANNING, harnessVersion: '2.1.328' },
    prompt: { sha256: 'a'.repeat(64) },
    headroomAtStart: null,
  });
  append(env, 'retro.ended', ago(0.9), { retro: 'ret_1', via: 'exit', exitCode: 0 });
  new SessionFixture(env.claudeConfig, worktree, 'claude-ret-1')
    .human(ago(0.99), '/retro')
    .assistant(ago(0.98), 'claude-opus-5-5', 'medium', { input: 100, output: 50 })
    .costState(1.25)
    .write();

  const json = await env.runCli(['report', '--json']);
  assert.equal(json.code, 0, json.output);
  const body = JSON.parse(json.output) as {
    retros: { sessions: number; tokens: number; sevenDayPct: number | null; notionalCostUSD: number };
    planning: { sessions: number; tokens: number; notionalCostUSD: number };
    tickets: Array<{ cost: { notionalCostUSD: number }; parts: { planning: { notionalCostUSD: number } } }>;
    maps: unknown[];
  };
  assert.deepEqual(body.retros, { sessions: 1, tokens: 150, sevenDayPct: null, notionalCostUSD: 1.25 });
  assert.deepEqual([body.planning.sessions, body.planning.tokens, body.planning.notionalCostUSD], [0, 0, 0]);
  assert.equal(body.tickets[0]?.cost.notionalCostUSD, 0);
  assert.deepEqual(body.maps, []);

  const text = await env.runCli(['report']);
  assert.match(text.output, /Planning: 0 sessions .*\nRetros: 1 session · 150 tokens · ~7d quota - · ~\$1\.25 notional/);
  const server = await ui(t, env);
  const ticket = (await server.getJson('api/ticket?repo=acme/widgets&issue=7')).body as { cost: { total: { notionalCostUSD: number } }; planning: unknown[] };
  assert.equal(ticket.cost?.total.notionalCostUSD, 0);
  assert.deepEqual(ticket.planning, []);
});

test('the Ticket detail carries each Attempt\'s open lines, and clearing one clears it there too', async (t) => {
  const env = setup(t);
  addIssues(env, 1);
  attempt(env, 'att_a', 1, { blame: 'environment' });
  verdict(env, 'att_a', 'run_1');
  // Ungraded, with and without a transcript to grade from.
  attempt(env, 'att_b', 1);
  observe(env, 'attempt', 'att_b', ['/transcripts/b.jsonl']);
  attempt(env, 'att_bare', 1);
  const server = await ui(t, env);
  const attempts = async () => {
    const response = await server.getJson('api/ticket?repo=acme/widgets&issue=1');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return Object.fromEntries(
      (response.body as { attempts: Array<{ id: string; disagreement: { run: string } | null; retroCandidate: unknown; awaitsGrading: boolean }> }).attempts.map(
        (entry) => [entry.id, [entry.disagreement?.run ?? null, entry.retroCandidate, entry.awaitsGrading]],
      ),
    );
  };

  assert.deepEqual(await attempts(), {
    att_a: ['run_1', { inferred: false, graderReason: 'the human rescued it' }, false],
    att_b: [null, null, true],
    att_bare: [null, null, false],
  });

  await server.postJson('api/ruling', { attempt: 'att_a', run: 'run_1', right: 'v1' });
  await server.postJson('api/retro/skip', { attempt: 'att_a' });

  assert.deepEqual((await attempts())['att_a'], [null, null, false]);
  assert.deepEqual(await boardFlags(server, 1), { unmarked: false, graderDisagreement: false, retroCandidate: false });
});
