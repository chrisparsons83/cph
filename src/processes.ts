import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';

/** How long a stray process gets after SIGTERM before SIGKILL. */
const TERM_GRACE_MS = 3_000;

/** A process left running in a removed worktree, as `worktree.removed` records it. */
export interface StoppedProcess {
  pid: number;
  command: string;
}

/**
 * Stops every process whose working directory is inside `path`: SIGTERM, then SIGKILL for any
 * still alive after a grace period. This process and its ancestors are never signalled.
 */
export function stopProcessesIn(path: string): StoppedProcess[] {
  const spared = ancestry(process.pid);
  const found = listProcesses().filter(
    (entry) => !spared.has(entry.pid) && isInside(entry.cwd, path),
  );
  const stopped: StoppedProcess[] = [];
  for (const entry of found) {
    if (signal(entry.pid, 'SIGTERM')) {
      stopped.push({ pid: entry.pid, command: entry.command });
    }
  }
  const deadline = Date.now() + TERM_GRACE_MS;
  let alive = stopped.filter((entry) => isAlive(entry.pid));
  while (alive.length > 0 && Date.now() < deadline) {
    sleep(100);
    alive = alive.filter((entry) => isAlive(entry.pid));
  }
  for (const entry of alive) {
    signal(entry.pid, 'SIGKILL');
  }
  return stopped;
}

/**
 * Which process a record was started by, exactly enough to know it again: a pid is reused, and
 * after a restart belongs to something else.
 */
export interface ProcessDetails {
  pid: number;
  /** When it started, in the kernel's clock ticks since boot. */
  startTicks: string;
  /** The boot it ran in. */
  bootId: string;
}

/** This process, or null where `/proc` can't say (not Linux). */
export function ownProcess(): ProcessDetails | null {
  const startTicks = startTicksOf(process.pid);
  const bootId = currentBootId();
  return startTicks === null || bootId === null ? null : { pid: process.pid, startTicks, bootId };
}

/** Whether exactly that process is still running, now or since a restart. */
function stillRuns({ pid, startTicks, bootId }: ProcessDetails): boolean {
  return bootId === currentBootId() && startTicks === startTicksOf(pid) && isAlive(pid);
}

function currentBootId(): string | null {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return null;
  }
}

function startTicksOf(pid: number): string | null {
  return statFields(pid)?.[19] ?? null;
}

/** The Harnesses cph launches, and its own wrappers, by the file name of the program or script. */
const HARNESS_PROGRAMS = new Set([
  'claude',
  'dsh-tui',
  'dsh-tui.js',
  'dsh',
  'dsh.js',
  'cph-claude',
  'cph-dsh',
  'wrapper-claude.js',
  'wrapper-dsh.js',
]);

/** Whether a command line runs a Harness or its wrapper, directly or through an interpreter such as node. */
function isHarnessCommand(command: string): boolean {
  return command
    .split(' ')
    .filter((word) => !word.startsWith('-'))
    .slice(0, 2)
    .some((word) => HARNESS_PROGRAMS.has(basename(word)));
}

/**
 * The Harnesses running on this machine, read once, on the first question. `excludeSelf` leaves out
 * this process and those above it, for a wrapper asking whether anything else is at work.
 */
export class RunningHarnesses {
  private listed: ReturnType<typeof tryListProcesses> | undefined;

  constructor(private readonly options: { excludeSelf?: boolean } = {}) {}

  /**
   * Whether a Harness may still be at work in `worktree`: `wrapper` still runs, or any Harness or
   * wrapper has its working directory there, since a Harness can outlive a killed wrapper and an
   * old record names no wrapper at all. Where `/proc` can't be read the answer is yes, so that two
   * Harnesses never run on one conversation.
   */
  mayRunIn(worktree: string, wrapper: ProcessDetails | null): boolean {
    this.listed ??= tryListProcesses();
    if (this.listed === null) return true;
    if (wrapper !== null && stillRuns(wrapper)) return true;
    const spared = this.options.excludeSelf === true ? ancestry(process.pid) : new Set<number>();
    return this.listed.some(
      (entry) => !spared.has(entry.pid) && isInside(entry.cwd, worktree) && isHarnessCommand(entry.command) && isAlive(entry.pid),
    );
  }
}

interface ListedProcess {
  pid: number;
  cwd: string;
  command: string;
}

function listProcesses(): ListedProcess[] {
  return tryListProcesses() ?? [];
}

/** Every process whose working directory can be read, or null where there is no `/proc`. */
function tryListProcesses(): ListedProcess[] | null {
  let entries: string[];
  try {
    entries = readdirSync('/proc').filter((entry) => /^\d+$/.test(entry));
  } catch {
    return null;
  }
  // This process at least is always listed.
  if (entries.length === 0) return null;
  return entries.flatMap((entry) => {
    try {
      // A deleted directory reads back with this suffix.
      const cwd = readlinkSync(`/proc/${entry}/cwd`).replace(/ \(deleted\)$/, '');
      const command = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').join(' ').trim();
      return [{ pid: Number(entry), cwd, command }];
    } catch {
      // Gone already, or not ours to read.
      return [];
    }
  });
}

/** `pid` and every process above it. */
function ancestry(pid: number): Set<number> {
  const result = new Set<number>();
  let current = pid;
  while (current > 1 && !result.has(current)) {
    result.add(current);
    const parent = parentOf(current);
    if (parent === null) break;
    current = parent;
  }
  return result;
}

function parentOf(pid: number): number | null {
  const parent = Number(statFields(pid)?.[1]);
  return Number.isInteger(parent) ? parent : null;
}

function isAlive(pid: number): boolean {
  const state = statFields(pid)?.[0];
  return state !== undefined && state !== 'Z';
}

/**
 * The fields of `/proc/<pid>/stat` from the state on (state, parent pid, …; the start time is the
 * 20th), or null once the process is gone. The command name before them is in parentheses and may
 * hold spaces.
 */
function statFields(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).trim().split(' ');
  } catch {
    return null;
  }
}

function signal(pid: number, name: NodeJS.Signals): boolean {
  try {
    process.kill(pid, name);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** `path` is `folder` or somewhere under it. */
export function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}
