import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ALLOCATE_FOREVER, systemdScopesWork } from './helpers/memory.js';

const CAPPED = fileURLToPath(new URL('../scripts/capped', import.meta.url));

test('a command run through scripts/capped is killed at its memory cap', { skip: !systemdScopesWork() && 'no systemd --user here' }, () => {
  const result = spawnSync(CAPPED, ['200M', '--', process.execPath, '-e', ALLOCATE_FOREVER], {
    encoding: 'utf8',
    timeout: 30_000,
  });

  assert.equal(result.signal, 'SIGKILL', result.stderr);
});

test('scripts/capped runs its command inside cph.slice and passes its exit code through', { skip: !systemdScopesWork() && 'no systemd --user here' }, () => {
  const result = spawnSync(CAPPED, ['200M', '--', 'sh', '-c', 'cat /proc/self/cgroup; exit 3'], { encoding: 'utf8' });

  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stdout, /\/cph\.slice\//);
  assert.equal(result.stderr, '');
});

test('scripts/capped caps cph.slice at CPH_SLICE_MEMORY_MAX, with off leaving the total uncapped', { skip: !systemdScopesWork() && 'no systemd --user here' }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cph-capped-slice-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const log = join(root, 'systemctl.log');
  writeFileSync(join(root, 'systemctl'), `#!/bin/sh\necho "$*" >> '${log}'\nexit 0\n`);
  chmodSync(join(root, 'systemctl'), 0o755);
  const env = { ...process.env, PATH: [root, process.env['PATH'] ?? ''].join(delimiter) };

  const capped = spawnSync(CAPPED, ['200M', '--', 'true'], { encoding: 'utf8', env: { ...env, CPH_SLICE_MEMORY_MAX: '7G' } });
  const uncapped = spawnSync(CAPPED, ['200M', '--', 'true'], { encoding: 'utf8', env: { ...env, CPH_SLICE_MEMORY_MAX: 'off' } });

  assert.equal(capped.status, 0, capped.stderr);
  assert.equal(uncapped.status, 0, uncapped.stderr);
  assert.equal(
    readFileSync(log, 'utf8'),
    '--user set-property --runtime cph.slice MemoryMax=7G\n--user set-property --runtime cph.slice MemoryMax=infinity\n',
  );
});

test('with no systemd-run on PATH at all, scripts/capped warns once and runs the command directly, once', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cph-capped-missing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ran = join(root, 'ran.log');

  const result = spawnSync(CAPPED, ['3G', '--', '/bin/sh', '-c', `echo once >> '${ran}'; exit 5`], {
    encoding: 'utf8',
    env: { ...process.env, PATH: root },
  });

  assert.equal(result.status, 5, result.stderr);
  assert.equal(readFileSync(ran, 'utf8'), 'once\n');
  const warnings = result.stderr.trim().split('\n');
  assert.equal(warnings.length, 1, result.stderr);
  assert.match(warnings[0] ?? '', /without a memory cap/);
});

test('without a working systemd-run, scripts/capped warns once and runs the command directly, once', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cph-capped-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const log = join(root, 'systemd-run.log');
  const ran = join(root, 'ran.log');
  writeFileSync(join(root, 'systemd-run'), `#!/bin/sh\necho "$*" >> '${log}'\necho 'Failed to connect to bus' >&2\nexit 1\n`);
  chmodSync(join(root, 'systemd-run'), 0o755);

  const result = spawnSync(CAPPED, ['3G', '--', 'sh', '-c', `echo once >> '${ran}'; exit 4`], {
    encoding: 'utf8',
    env: { ...process.env, PATH: [root, process.env['PATH'] ?? ''].join(delimiter) },
  });

  assert.equal(result.status, 4, result.stderr);
  assert.equal(readFileSync(ran, 'utf8'), 'once\n');
  assert.equal(readFileSync(log, 'utf8'), '--user --scope --quiet -- true\n', 'only the probe went to systemd-run');
  const warnings = result.stderr.trim().split('\n');
  assert.equal(warnings.length, 1, result.stderr);
  assert.match(warnings[0] ?? '', /without a memory cap/);
});
