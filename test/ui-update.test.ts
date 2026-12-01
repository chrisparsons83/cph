import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import type { VersionStatus } from '../src/ui-update.js';
import { createTestEnv, type CphCheckout, type TestEnv, type UiServer } from './helpers/harness.js';

/** Makes the test's `cph ui` wait only briefly for git to go quiet, so a test sees an update quickly. */
const QUICK_UPDATE = { CPH_UI_UPDATE_DELAY_MS: '200' };

async function version(ui: UiServer): Promise<VersionStatus> {
  return (await ui.getJson('api/version')).body as VersionStatus;
}

async function eventually<T>(read: () => T | Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    let value: T | undefined;
    try {
      value = await read();
    } catch {
      // A server between children refuses the connection for a moment.
    }
    if (value !== undefined && done(value)) return value;
    assert.ok(Date.now() < deadline, `timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function pnpmCalls(env: TestEnv): string[] {
  return env.logs('pnpm').map((call) => call.argv.join(' '));
}

async function startWatching(t: test.TestContext): Promise<{ env: TestEnv; checkout: CphCheckout; ui: UiServer; base: string }> {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const checkout = env.createCphCheckout();
  const ui = await env.startUi({ cli: checkout.cli, env: QUICK_UPDATE });
  t.after(() => ui.stop());
  const base = checkout.git(['rev-parse', 'HEAD']);
  assert.deepEqual(await version(ui), { version: base, failedUpdate: null });
  return { env, checkout, ui, base };
}

test('a new commit in its checkout rebuilds cph ui and restarts it on the same address, without a browser tab', async (t) => {
  const { env, checkout, ui } = await startWatching(t);

  const next = checkout.commit();

  await eventually(() => version(ui), (status) => status.version === next, 'the restarted server reports the new commit');
  const builds = env.logs('pnpm');
  assert.deepEqual(builds.map((call) => call.argv), [['build']], 'an unchanged lockfile skips the install');
  assert.equal(builds[0]!.cwd, checkout.root);
  assert.equal(env.logs('browser').length, 1, 'only the first start opens the browser');
  assert.match(ui.output(), new RegExp(`restarted on ${next.slice(0, 7)}`));
});

test('a lockfile change installs the frozen lockfile before building', async (t) => {
  const { env, checkout, ui } = await startWatching(t);

  const next = checkout.commit('pnpm-lock.yaml');

  await eventually(() => version(ui), (status) => status.version === next, 'the server restarts on the new commit');
  assert.deepEqual(pnpmCalls(env), ['install --frozen-lockfile', 'build']);
});

test('a failed build keeps the old server, says so, and the next good commit clears it', async (t) => {
  const { env, checkout, ui, base } = await startWatching(t);
  env.failPnpm('tsc: error TS2322 in ui.ts');

  const broken = checkout.commit();

  const failed = await eventually(() => version(ui), (status) => status.failedUpdate !== null, 'the page hears of the failure');
  assert.equal(failed.version, base, 'the old server keeps serving');
  assert.deepEqual(failed.failedUpdate, { to: broken, running: base, message: 'tsc: error TS2322 in ui.ts' });
  assert.match(ui.output(), /tsc: error TS2322 in ui\.ts/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(pnpmCalls(env).length, 1, 'the same commit is not built again');

  env.failPnpm(null);
  const fixed = checkout.commit();

  assert.deepEqual(
    await eventually(() => version(ui), (status) => status.version === fixed, 'the fix restarts the server'),
    { version: fixed, failedUpdate: null },
  );
});

test('several quick HEAD moves build only the final commit', async (t) => {
  const { env, checkout, ui } = await startWatching(t);

  checkout.commit();
  checkout.commit();
  const last = checkout.commit();

  await eventually(() => version(ui), (status) => status.version === last, 'the server restarts on the last commit');
  assert.deepEqual(pnpmCalls(env), ['build']);
});

test('a commit landing during a build is built too before the restart', async (t) => {
  const { env, checkout, ui, base } = await startWatching(t);
  const release = join(env.root, 'release-build');
  env.holdPnpmBuild(release);

  checkout.commit();
  await eventually(() => pnpmCalls(env), (calls) => calls.length === 1, 'the first build starts');
  const last = checkout.commit();
  env.holdPnpmBuild(null);
  writeFileSync(release, '');

  await eventually(() => version(ui), (status) => status.version !== base, 'the server restarts');
  assert.equal((await version(ui)).version, last, 'it restarts once, on the newest commit');
  assert.deepEqual(pnpmCalls(env), ['build', 'build']);
});

test('switching to a branch in a subfolder of refs/heads keeps watching it', async (t) => {
  const { env, checkout, ui } = await startWatching(t);

  checkout.git(['checkout', '-q', '-b', 'fix/lid']);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const next = checkout.commit();

  await eventually(() => version(ui), (status) => status.version === next, 'the commit on fix/lid restarts the server');
  assert.deepEqual(pnpmCalls(env), ['build']);
});

test('a checkout on a detached HEAD is not watched', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const checkout = env.createCphCheckout();
  checkout.git(['checkout', '--detach']);
  const ui = await env.startUi({ cli: checkout.cli, env: QUICK_UPDATE });
  t.after(() => ui.stop());

  checkout.commit();
  await new Promise((resolve) => setTimeout(resolve, 400));

  assert.deepEqual(pnpmCalls(env), []);
  assert.deepEqual(await version(ui), { version: null, failedUpdate: null });
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`${signal} to cph ui stops its server and exits`, async (t) => {
    const { ui } = await startWatching(t);

    await ui.stop(signal);

    await assert.rejects(fetch(new URL('api/version', ui.url)), 'nothing serves the page any more');
  });
}

test('a branch in a subfolder is still watched after git packs its ref and removes the subfolder', async (t) => {
  const { env, checkout, ui } = await startWatching(t);
  checkout.git(['checkout', '-q', '-b', 'fix/lid']);
  await new Promise((resolve) => setTimeout(resolve, 400));
  checkout.git(['pack-refs', '--all', '--prune']);
  await new Promise((resolve) => setTimeout(resolve, 400));

  const next = checkout.commit();

  await eventually(() => version(ui), (status) => status.version === next, 'the commit on fix/lid restarts the server');
  assert.deepEqual(pnpmCalls(env), ['build']);
});

test('a running server keeps serving the page it started with while dist/web is rebuilt under it', async (t) => {
  const { checkout, ui } = await startWatching(t);

  rmSync(join(checkout.root, 'dist', 'web'), { recursive: true, force: true });

  const page = await fetch(ui.url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<html/i);
});
