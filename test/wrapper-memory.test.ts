import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { createTestEnv, type StubCall, type TestEnv } from './helpers/harness.js';
import { systemdScopesWork } from './helpers/memory.js';

const ORCA_ARGS = ['--prefill', '/implement 42'];
const NO_SYSTEMD = !systemdScopesWork() && 'no systemd --user here';
const WARNING = /without a memory cap/g;

/** The Harness launch itself, not the `--version` read before it. */
function launches(env: TestEnv): StubCall[] {
  return env.logs('claude').filter((call) => !call.argv.includes('--version'));
}

test('an Attempt\'s Harness runs in its own capped scope inside cph.slice, with its environment intact', { skip: NO_SYSTEMD }, async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  await env.planLaunch();

  const result = await env.runWrapper({ args: ORCA_ARGS, env: { CPH_AGENT_MEMORY_MAX: undefined, ORCA_PANE_KEY: 'pane-7' } });

  assert.equal(result.code, 0, result.output);
  const [launch, ...others] = launches(env);
  assert.equal(others.length, 0, 'the Harness launched once');
  assert.match(launch?.cgroup ?? '', /\/cph\.slice\/run-[^/]+\.scope$/);
  assert.equal(launch?.env['ORCA_PANE_KEY'], 'pane-7');
  assert.equal(launch?.env['ORCA_WORKTREE_ID'], 'wt-test');
  assert.doesNotMatch(result.output, WARNING);
});

test('a Harness that allocates without limit is killed at CPH_AGENT_MEMORY_MAX and the wrapper reports 137', { skip: NO_SYSTEMD }, async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const result = await env.runWrapper({
    args: ORCA_ARGS,
    env: { ORCA_WORKTREE_ID: undefined, CPH_AGENT_MEMORY_MAX: '200M', STUB_CLAUDE_ALLOCATE: '1' },
  });

  assert.equal(result.code, 137, result.output);
});

test('a launch caps cph.slice at CPH_SLICE_MEMORY_MAX, with off leaving the total uncapped', { skip: NO_SYSTEMD }, async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const capped = await env.runWrapper({
    args: ORCA_ARGS,
    env: { ORCA_WORKTREE_ID: undefined, CPH_AGENT_MEMORY_MAX: '6G', CPH_SLICE_MEMORY_MAX: '7G' },
  });
  const uncapped = await env.runWrapper({
    args: ORCA_ARGS,
    env: { ORCA_WORKTREE_ID: undefined, CPH_AGENT_MEMORY_MAX: '6G', CPH_SLICE_MEMORY_MAX: 'off' },
  });

  assert.equal(capped.code, 0, capped.output);
  assert.equal(uncapped.code, 0, uncapped.output);
  assert.deepEqual(
    env.logs('systemctl').map((call) => call.argv),
    [
      ['--user', 'set-property', '--runtime', 'cph.slice', 'MemoryMax=7G'],
      ['--user', 'set-property', '--runtime', 'cph.slice', 'MemoryMax=infinity'],
    ],
  );
});

test('a wsl.exe launch with no user-bus variables still runs capped, and the Harness sees them set', { skip: NO_SYSTEMD }, async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const uid = process.getuid?.() ?? 0;

  const result = await env.runWrapper({
    args: ORCA_ARGS,
    env: { ORCA_WORKTREE_ID: undefined, CPH_AGENT_MEMORY_MAX: '6G', XDG_RUNTIME_DIR: undefined, DBUS_SESSION_BUS_ADDRESS: undefined },
  });

  assert.equal(result.code, 0, result.output);
  const [launch] = launches(env);
  assert.match(launch?.cgroup ?? '', /\/cph\.slice\//);
  assert.equal(launch?.env['XDG_RUNTIME_DIR'], `/run/user/${String(uid)}`);
  assert.equal(launch?.env['DBUS_SESSION_BUS_ADDRESS'], `unix:path=/run/user/${String(uid)}/bus`);
});

test('with no systemd-run on PATH at all, the Harness launches directly, once, after one warning', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const bare = join(env.root, 'no-systemd-bin');
  mkdirSync(bare, { recursive: true });
  symlinkSync(join(env.realBin, 'claude'), join(bare, 'claude'));
  symlinkSync(process.execPath, join(bare, 'node'));

  const result = await env.runWrapper({
    args: ORCA_ARGS,
    env: { ORCA_WORKTREE_ID: undefined, CPH_AGENT_MEMORY_MAX: '6G', PATH: bare },
  });

  assert.equal(result.code, 0, result.output);
  assert.equal(launches(env).length, 1);
  assert.equal(result.output.match(WARNING)?.length, 1, result.output);
  assert.deepEqual(env.logs('systemd-run'), [], 'systemd-run was never found');
});

test('without a working systemd-run the Harness launches directly, once, after one warning', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.breakSystemdRun();

  const result = await env.runWrapper({ args: ORCA_ARGS, env: { ORCA_WORKTREE_ID: undefined, CPH_AGENT_MEMORY_MAX: '6G' } });

  assert.equal(result.code, 0, result.output);
  assert.equal(launches(env).length, 1);
  assert.deepEqual(
    env.logs('systemd-run').map((call) => call.argv),
    [['--user', '--scope', '--quiet', '--', 'true']],
    'only the probe went to systemd-run',
  );
  assert.equal(result.output.match(WARNING)?.length, 1, result.output);
});

test('CPH_AGENT_MEMORY_MAX=off and non-TTY calls launch bare, without asking systemd', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.breakSystemdRun();

  const off = await env.runWrapper({ args: ORCA_ARGS, env: { ORCA_WORKTREE_ID: undefined, CPH_AGENT_MEMORY_MAX: 'off' } });
  const piped = await env.runWrapper({ args: ['--version'], tty: false, env: { CPH_AGENT_MEMORY_MAX: '6G' } });

  assert.equal(off.code, 0, off.output);
  assert.equal(piped.code, 0, piped.output);
  assert.deepEqual(env.logs('systemd-run'), []);
  assert.doesNotMatch(off.output + piped.output, WARNING);
});
