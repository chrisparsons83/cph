import { spawnSync } from 'node:child_process';

import { systemdScopesWork } from '../../src/memory-cap.js';

/** Whether this machine can start a transient `systemd-run --user` scope; the cap tests skip when not. */
export { systemdScopesWork };

/**
 * Whether this machine's systemd accepts `OOMPolicy` on a transient scope (253 and later). Read
 * from the version, not the launch's own probe, so a broken probe fails these tests instead of
 * skipping them.
 */
export function systemdOomPolicyWorks(): boolean {
  const version = spawnSync('systemctl', ['--version'], { encoding: 'utf8' }).stdout ?? '';
  return systemdScopesWork() && Number(/^systemd (\d+)/.exec(version)?.[1]) >= 253;
}

/**
 * A node one-liner that allocates Buffers until something stops it. It gives up at 2 GiB, well past
 * any cap the tests set, so a host that does not enforce the cap is not exhausted.
 */
export const ALLOCATE_RUNAWAY = 'const kept = []; while (kept.length < 2048) kept.push(Buffer.alloc(1 << 20, 1));';
