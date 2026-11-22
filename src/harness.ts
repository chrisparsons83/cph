import { accessSync, constants, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

import { CphError } from './errors.js';
import { tryRunCommand } from './exec.js';
import { homeDirectory } from './home.js';

/**
 * Finds the real Harness binary rather than the wrapper. A wrapper installed as `claude`
 * is skipped by resolving symlinks and comparing them with this process's entry script.
 */
export function findRealBinary(
  name: string,
  selfPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const self = realPath(selfPath);
  const pathValue = env['PATH'] ?? '';

  for (const directory of pathValue.split(delimiter)) {
    if (directory === '') {
      continue;
    }
    const candidate = join(directory, name);

    let real: string;
    try {
      real = realpathSync(candidate);
      accessSync(candidate, constants.X_OK);
      if (!statSync(real).isFile()) {
        continue;
      }
    } catch {
      continue;
    }

    if (self !== null && real === self) {
      continue;
    }
    return candidate;
  }

  throw new CphError(`cannot find the real ${name} on PATH; the wrapper must not call itself`);
}

export function readHarnessVersion(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const result = tryRunCommand(binary, ['--version'], { env });
  if (result === null) {
    return 'unknown';
  }

  const output = result.stdout.trim();
  const version = /\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/.exec(output);
  if (version) {
    return version[0];
  }
  return output.split('\n', 1)[0]?.trim() || 'unknown';
}

/**
 * Mirrors the `claude` shell function Orca installs (Orca's claude-shell-function.ts), which
 * an `agentCmdOverrides` entry bypasses. Only the parts that pick CLAUDE_CONFIG_DIR are needed.
 */
export function applyClaudeProfile(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result = { ...env };
  const pointerValue = result['ORCA_CLAUDE_PROFILE_POINTER'];
  if (pointerValue === undefined || pointerValue === '') {
    return result;
  }

  let pointer = pointerValue;
  if (pointer.startsWith('~/')) {
    pointer = join(homeDirectory(env), pointer.slice(2));
  }

  let profile = '';
  try {
    profile = readFileSync(pointer, 'utf8').replace(/\r?\n+$/, '');
  } catch {
    // A missing pointer file means "System default", exactly as the shell function treats it.
  }

  const current = result['CLAUDE_CONFIG_DIR'];
  const injected = result['ORCA_CLAUDE_INJECTED_CONFIG_DIR'];
  const userConfig = result['ORCA_CLAUDE_USER_CONFIG_DIR'];
  if (
    current !== undefined &&
    current !== '' &&
    current !== (injected ?? '') &&
    (userConfig === undefined || trimTrailingSlash(current) !== trimTrailingSlash(userConfig))
  ) {
    // A value chosen in this pane (other than the user's own) wins.
    return result;
  }

  if (profile === '') {
    if (current !== undefined && current !== '' && userConfig !== undefined && userConfig !== '') {
      result['CLAUDE_CONFIG_DIR'] = userConfig;
      delete result['ORCA_CLAUDE_INJECTED_CONFIG_DIR'];
    } else {
      delete result['CLAUDE_CONFIG_DIR'];
      delete result['ORCA_CLAUDE_INJECTED_CONFIG_DIR'];
    }
    return result;
  }

  if (!isAbsolute(profile)) {
    throw new CphError(`Orca's Claude profile "${profile}" is not an absolute path`);
  }

  try {
    mkdirSync(profile, { recursive: true, mode: 0o700 });
  } catch {
    // The shell function ignores this too, then launches with CLAUDE_CONFIG_DIR set.
  }
  result['CLAUDE_CONFIG_DIR'] = profile;
  result['ORCA_CLAUDE_INJECTED_CONFIG_DIR'] = profile;
  return result;
}

function realPath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function trimTrailingSlash(path: string): string {
  return path.replace(/\/+$/, '');
}
