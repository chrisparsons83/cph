import { readdirSync, readFileSync, readlinkSync } from 'node:fs';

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

function listProcesses(): Array<{ pid: number; cwd: string; command: string }> {
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    if (!/^\d+$/.test(entry)) return [];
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
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name is in parentheses and may hold spaces; the parent pid is two fields after it.
    const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    return Number.isInteger(parent) ? parent : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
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
