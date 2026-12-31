import { systemdOomPolicyWorks, systemdScopesWork } from '../../src/memory-cap.js';

/** Whether this machine can start a transient `systemd-run --user` scope; the cap tests skip when not. */
export { systemdScopesWork };

/** Whether this machine's systemd accepts `OOMPolicy` on a transient scope. */
export { systemdOomPolicyWorks };

/** A node one-liner that allocates Buffers until something stops it. */
export const ALLOCATE_FOREVER = 'const kept = []; for (;;) kept.push(Buffer.alloc(1 << 20, 1));';
