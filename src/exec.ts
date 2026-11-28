import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { constants } from 'node:os';

import { CphError } from './errors.js';

export interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Written to the command's stdin. */
  input?: string;
}

export interface InheritedOptions extends CommandOptions {
  /** Called once the child exists, so the caller can forward signals to it. */
  onSpawn?: (child: ChildProcess) => void;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  status: number | null;
}

/** Runs a short helper command (`orca-ide`, `gh`, `git`, `claude --version`) and captures its output. */
export function runCommand(command: string, args: readonly string[], options: CommandOptions = {}): CommandResult {
  const result = captureCommand(command, args, options);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    const suffix = detail === '' ? '' : `: ${firstLine(detail)}`;
    throw new CphError(`${command} ${args.join(' ')} failed (exit ${String(result.status)})${suffix}`);
  }
  return result;
}

/** Like `runCommand`, but hands back what the command printed even when it exits non-zero. */
export function captureCommand(command: string, args: readonly string[], options: CommandOptions = {}): CommandResult {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    input: options.input,
    timeout: options.timeoutMs ?? 15_000,
    maxBuffer: 16 * 1024 * 1024,
  });

  if (result.error) {
    throw new CphError(`cannot run ${command}: ${result.error.message}`);
  }

  return { stdout: result.stdout, stderr: result.stderr, status: result.status };
}

/** Runs the Harness in this terminal and waits for it, so the wrapper can keep going afterwards. */
export function spawnInherited(
  command: string,
  args: readonly string[],
  options: InheritedOptions = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: 'inherit',
    });
    options.onSpawn?.(child);
    child.once('error', (error) => {
      reject(new CphError(`cannot start ${command}: ${error.message}`));
    });
    child.once('close', (code, signal) => {
      resolve(code ?? exitCodeOf(signal));
    });
  });
}

/** A process ended by a signal exits as a shell would report it: 128 + the signal (137 for SIGKILL). */
function exitCodeOf(signal: NodeJS.Signals | null): number {
  const number = signal === null ? undefined : constants.signals[signal];
  return number === undefined ? 1 : 128 + number;
}

/** Runs a command and returns null instead of throwing when it exits non-zero. */
export function tryRunCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions = {},
): CommandResult | null {
  try {
    return runCommand(command, args, options);
  } catch {
    return null;
  }
}

function firstLine(text: string): string {
  return text.split('\n', 1)[0]?.trim() ?? '';
}
