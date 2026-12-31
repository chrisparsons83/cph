import { basename } from 'node:path';

import { captureCommand, spawnInherited, type InheritedOptions } from './exec.js';

/** Every capped Harness launch and test run shares this slice, so together they stay under its total. */
const SLICE = 'cph.slice';
const DEFAULT_HARNESS_MAX = '6G';
const DEFAULT_SLICE_MAX = '12G';

/**
 * Starts a Harness launch in its own transient systemd scope, capped at `CPH_AGENT_MEMORY_MAX`
 * (default 6G, `off` to disable) inside the shared `cph.slice`, so a runaway process the Harness
 * starts (a test run, a build) is OOM-killed on its own instead of taking the machine down (#114),
 * and `OOMPolicy=continue` keeps the Harness alive to see the failed command (#150).
 *
 * Where systemd --user is unavailable it warns once and launches directly. It probes first and
 * never retries a failed real launch, which could start the Harness twice. The probe also checks
 * whether systemd accepts `OOMPolicy` on a scope; where it does not, the launch stays capped
 * without that property.
 */
export function spawnCapped(command: string, args: readonly string[], options: InheritedOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const harnessMax = env['CPH_AGENT_MEMORY_MAX'] ?? DEFAULT_HARNESS_MAX;
  if (harnessMax === 'off') {
    return spawnInherited(command, args, options);
  }

  const busEnv = withUserBus(env);
  const probe = probeSystemd(busEnv, options.cwd);
  if (!probe.available) {
    process.stderr.write(`cph: systemd-run --user is unavailable; launching ${basename(command)} without a memory cap\n`);
    return spawnInherited(command, args, options);
  }

  capSlice(env['CPH_SLICE_MEMORY_MAX'] ?? DEFAULT_SLICE_MAX, busEnv);
  const scope = [
    '--user',
    '--scope',
    '--quiet',
    '--collect',
    `--slice=${SLICE}`,
    '-p',
    `MemoryMax=${harnessMax}`,
    '-p',
    'MemorySwapMax=1G',
    ...(probe.oomPolicy ? ['-p', 'OOMPolicy=continue'] : []),
    '--',
    command,
    ...args,
  ];
  // A scope runs the command in place (systemd-run execs it), so stdio, signals and the exit
  // status reach the wrapper exactly as a direct launch's would.
  return spawnInherited('systemd-run', scope, { ...options, env: busEnv });
}

/**
 * A wsl.exe launch starts outside systemd with neither user-bus variable set; `systemd-run
 * --user` works from there once they point at the user's runtime directory.
 */
function withUserBus(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const uid = process.getuid?.();
  if (uid === undefined) {
    return env;
  }
  const runtime = env['XDG_RUNTIME_DIR'] ?? `/run/user/${String(uid)}`;
  return {
    ...env,
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: env['DBUS_SESSION_BUS_ADDRESS'] ?? `unix:path=${runtime}/bus`,
  };
}

/** Whether a capped launch can start here; the tests that need a working scope skip when it cannot. */
export function systemdScopesWork(): boolean {
  return probeSystemd(withUserBus(process.env), undefined).available;
}

/** Whether this machine's systemd accepts `OOMPolicy` on a transient scope. */
export function systemdOomPolicyWorks(): boolean {
  return probeSystemd(withUserBus(process.env), undefined).oomPolicy;
}

interface SystemdProbe {
  available: boolean;
  oomPolicy: boolean;
}

function probeSystemd(env: NodeJS.ProcessEnv, cwd: string | undefined): SystemdProbe {
  if (!probeScope(env, cwd, [])) {
    return { available: false, oomPolicy: false };
  }
  return { available: true, oomPolicy: probeScope(env, cwd, ['-p', 'OOMPolicy=continue']) };
}

function probeScope(env: NodeJS.ProcessEnv, cwd: string | undefined, properties: readonly string[]): boolean {
  try {
    return (
      captureCommand('systemd-run', ['--user', '--scope', '--quiet', ...properties, '--', 'true'], {
        env,
        cwd,
        timeoutMs: 5_000,
      }).status === 0
    );
  } catch {
    return false;
  }
}

/** Sets the slice's total cap for this boot; the launch is still capped on its own if this fails. */
function capSlice(total: string, env: NodeJS.ProcessEnv): void {
  const limit = total === 'off' ? 'infinity' : total;
  let status: number | null = null;
  try {
    status = captureCommand('systemctl', ['--user', 'set-property', '--runtime', SLICE, `MemoryMax=${limit}`], {
      env,
      timeoutMs: 5_000,
    }).status;
  } catch {
    status = null;
  }
  if (status !== 0) {
    process.stderr.write(`cph: could not cap ${SLICE} at ${limit}; this launch is still capped on its own\n`);
  }
}
