import { spawnSync } from 'node:child_process';

/** A node one-liner that allocates Buffers until something stops it. */
export const ALLOCATE_FOREVER = 'const kept = []; for (;;) kept.push(Buffer.alloc(1 << 20, 1));';

/** Whether this machine can start a transient `systemd-run --user` scope; the cap tests skip when not. */
export function systemdScopesWork(): boolean {
  return spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--', 'true'], { stdio: 'ignore' }).status === 0;
}
