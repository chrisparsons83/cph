import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { createTestEnv, type TestEnv } from './helpers/harness.js';

/** Who the store's commits are by; the test home has no git config of its own. */
const IDENTITY = {
  GIT_AUTHOR_NAME: 'cph test',
  GIT_AUTHOR_EMAIL: 'cph@example.invalid',
  GIT_COMMITTER_NAME: 'cph test',
  GIT_COMMITTER_EMAIL: 'cph@example.invalid',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY } }).trim();
}

/** Makes the store a git repo; with `remote`, also a bare repo on disk as its `origin`. */
function initStore(env: TestEnv, remote = true): string {
  mkdirSync(env.cphHome, { recursive: true });
  git(env.cphHome, 'init', '-q', '-b', 'main');
  const bare = join(env.root, 'backup.git');
  if (remote) {
    git(env.root, 'init', '-q', '--bare', '-b', 'main', bare);
    git(env.cphHome, 'remote', 'add', 'origin', bare);
  }
  return bare;
}

function backup(env: TestEnv) {
  return env.runCli(['backup'], { env: IDENTITY });
}

test('cph backup says clearly when the store is not a git repo or has no remote', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  mkdirSync(env.cphHome, { recursive: true });

  const notRepo = await backup(env);
  assert.equal(notRepo.code, 1);
  assert.match(notRepo.output, /is not a git repo/);

  initStore(env, false);
  const noRemote = await backup(env);
  assert.equal(noRemote.code, 1);
  assert.match(noRemote.output, /has no git remote/);
});

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function blobNames(env: TestEnv): string[] {
  const blobs = join(env.cphHome, 'blobs');
  return existsSync(blobs) ? readdirSync(blobs).sort() : [];
}

test('cph backup deletes blobs nothing references, then commits the store and pushes it', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const bare = initStore(env);

  // A waiting launch references its spec blob before any event exists.
  await env.planLaunch();
  const [specBlob] = blobNames(env);
  assert.ok(specBlob, 'the launch planner stored the spec');
  assert.ok(readFileSync(join(env.cphHome, 'blobs', specBlob)).subarray(0, 4).equals(ZSTD_MAGIC), 'blobs are zstd-compressed');

  // An old transcript an event points at, an old one nothing points at, and a new one whose
  // event may not have landed yet.
  const kept = 'a'.repeat(64);
  const orphan = 'b'.repeat(64);
  const fresh = 'c'.repeat(64);
  const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  for (const hash of [kept, orphan, fresh]) {
    writeFileSync(join(env.cphHome, 'blobs', `${hash}.zst`), ZSTD_MAGIC);
  }
  for (const name of [`${kept}.zst`, `${orphan}.zst`, specBlob]) {
    utimesSync(join(env.cphHome, 'blobs', name), longAgo, longAgo);
  }
  env.appendEvent({
    v: 1,
    id: 'evt_obs',
    ts: '2026-11-22T10:00:00Z',
    type: 'attempt.observed',
    attempt: 'att_one',
    transcripts: [{ path: '/t.jsonl', sha256: kept, copiedTo: `blobs/${kept}.zst`, subagent: false }],
  });
  assert.throws(() => git(env.cphHome, 'rev-parse', 'HEAD'), 'cph commits nothing on its own');

  const result = await backup(env);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /deleted 1 unreferenced blob/);

  assert.deepEqual(blobNames(env), [`${kept}.zst`, `${fresh}.zst`, specBlob].sort());
  assert.equal(git(env.cphHome, 'status', '--porcelain'), '', 'everything is committed');
  const pushed = git(bare, 'ls-tree', '-r', '--name-only', 'main').split('\n');
  assert.ok(pushed.includes('events.jsonl'));
  assert.ok(pushed.includes(`blobs/${specBlob}`));
  assert.ok(pushed.includes(`blobs/${kept}.zst`));
  assert.ok(!pushed.includes(`blobs/${orphan}.zst`));

  // Nothing new: no empty commit, and the push is still tried.
  const again = await backup(env);
  assert.equal(again.code, 0, again.output);
  assert.match(again.output, /nothing new to commit/);
  assert.equal(git(bare, 'rev-list', '--count', 'main'), '1');

  // New events go out in the next commit.
  env.appendEvent({ v: 1, id: 'evt_end', ts: '2026-11-22T11:00:00Z', type: 'attempt.ended', attempt: 'att_one', via: 'page', reason: 'done' });
  assert.equal((await backup(env)).code, 0);
  assert.equal(git(bare, 'rev-list', '--count', 'main'), '2');
});

test('cph setup raises Claude Code transcript retention to a year and keeps the other settings', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const settings = join(env.claudeConfig, 'settings.json');
  const read = () => JSON.parse(readFileSync(settings, 'utf8')) as Record<string, unknown>;

  assert.equal((await env.runCli(['setup'])).code, 0);
  assert.deepEqual(read(), { cleanupPeriodDays: 365 });

  writeFileSync(settings, JSON.stringify({ cleanupPeriodDays: 30, statusLine: { type: 'command', command: 'cph statusline' } }));
  const raised = await env.runCli(['setup']);
  assert.equal(raised.code, 0, raised.output);
  assert.match(raised.output, /cleanupPeriodDays 30 → 365/);
  assert.deepEqual(read(), { cleanupPeriodDays: 365, statusLine: { type: 'command', command: 'cph statusline' } });

  writeFileSync(settings, JSON.stringify({ cleanupPeriodDays: 1000 }));
  assert.equal((await env.runCli(['setup'])).code, 0);
  assert.deepEqual(read(), { cleanupPeriodDays: 1000 }, 'a longer retention is never lowered');

  writeFileSync(settings, '{ not json');
  const broken = await env.runCli(['setup']);
  assert.equal(broken.code, 1);
  assert.match(broken.output, /settings\.json is not valid JSON/);
});

test('cph backup prunes past a damaged final line or marked damage, and refuses past any other', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const bare = initStore(env);
  const events = join(env.cphHome, 'events.jsonl');
  const orphan = join(env.cphHome, 'blobs', `${'b'.repeat(64)}.zst`);
  const addOrphan = () => {
    mkdirSync(join(env.cphHome, 'blobs'), { recursive: true });
    writeFileSync(orphan, ZSTD_MAGIC);
    const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(orphan, longAgo, longAgo);
  };
  const event = JSON.stringify({ v: 1, id: 'evt_one', ts: '2026-12-11T02:00:00Z', type: 'test.event' });
  const marker = JSON.stringify({ v: 1, id: 'evt_two', ts: '2026-12-11T02:00:01Z', type: 'store.damaged' });

  addOrphan();
  writeFileSync(events, `${event}\n${'\0'.repeat(100)}`);
  const torn = await backup(env);
  assert.equal(torn.code, 0, torn.output);
  assert.match(torn.output, /deleted 1 unreferenced blob/);
  assert.equal(git(bare, 'rev-list', '--count', 'main'), '1', 'pushed');

  addOrphan();
  writeFileSync(events, `${event}\nnot json\n${marker}\n${event}\n`);
  const marked = await backup(env);
  assert.equal(marked.code, 0, marked.output);
  assert.match(marked.output, /deleted 1 unreferenced blob/);

  addOrphan();
  writeFileSync(events, `${event}\nnot json\n${event}\n`);
  const corrupt = await backup(env);
  assert.equal(corrupt.code, 1);
  assert.match(corrupt.output, /events\.jsonl line 2 is not valid JSON/);
  assert.ok(existsSync(orphan), 'nothing pruned');
});
