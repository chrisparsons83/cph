import { canonical } from './attempt.js';
import { CphError } from './errors.js';
import { runCommand, tryRunCommand } from './exec.js';
import { localPath, type WorktreeInfo } from './orca.js';

export interface GitContext {
  /** The branch the Attempt forked from and its merge-base SHA. */
  base: { branch: string; sha: string };
  /** The branch the Attempt runs on. */
  branch: string;
}

export function readGitContext(
  cwd: string,
  worktree: WorktreeInfo | null,
  env: NodeJS.ProcessEnv = process.env,
): GitContext {
  const currentBranch =
    normalizeBranch(worktree?.branch) ??
    tryRunCommand('git', ['symbolic-ref', '--short', 'HEAD'], { cwd, env })?.stdout.trim() ??
    'HEAD';

  const baseRef =
    worktree?.baseRef ??
    tryRunCommand('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd, env })?.stdout.trim() ??
    currentBranch;
  const baseBranch = normalizeBranch(baseRef) ?? currentBranch;

  const mergeBase = worktree?.baseRef
    ? tryRunCommand('git', ['merge-base', 'HEAD', worktree.baseRef], { cwd, env })?.stdout.trim()
    : null;
  const baseSha =
    mergeBase ||
    (worktree?.baseRef
      ? tryRunCommand('git', ['rev-parse', worktree.baseRef], { cwd, env })?.stdout.trim()
      : null) ||
    tryRunCommand('git', ['rev-parse', 'HEAD'], { cwd, env })?.stdout.trim();

  if (!baseSha) {
    throw new CphError(`cannot work out the base commit in ${cwd}`);
  }

  return { base: { branch: baseBranch, sha: baseSha }, branch: currentBranch };
}

/** The commit checked out in `cwd`, or null when git can't say. */
export function readHead(cwd: string, env: NodeJS.ProcessEnv): string | null {
  return tryRunCommand('git', ['rev-parse', 'HEAD'], { cwd, env })?.stdout.trim() || null;
}

/** The error class a launch path refuses with, so `git.ts` can throw it without importing that path. */
export type RefusalClass = new (message: string) => Error;

/**
 * Refuses, with `Refusal`, a launch that would cut a worktree from a Project whose main worktree
 * (as Orca spells it) has no commit yet: Orca has no base to cut from, and with a prompt it hides
 * that behind a generic "could not confirm the launch outcome". Every launch that creates a
 * worktree calls this before it writes a pending launch or calls Orca. A main worktree git can't
 * read at all is left for Orca to report.
 */
export function requireFirstCommit(
  repo: string,
  mainWorktree: string | null,
  env: NodeJS.ProcessEnv,
  Refusal: RefusalClass,
): void {
  if (mainWorktree === null) {
    return;
  }
  const options = { cwd: localPath(mainWorktree), env };
  if (tryRunCommand('git', ['rev-parse', '--git-dir'], options) === null) {
    return;
  }
  if (tryRunCommand('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], options) === null) {
    throw new Refusal(`${repo} has no commits yet: push a first commit, then retry.`);
  }
}

/** Whether `path` is still the top folder of a git worktree. */
export function isWorktreeRoot(path: string, env: NodeJS.ProcessEnv): boolean {
  const top = tryRunCommand('git', ['rev-parse', '--show-toplevel'], { cwd: path, env })?.stdout.trim();
  return top !== undefined && canonical(top) === canonical(path);
}

/** Each uncommitted change to a tracked file, as `git status` lists it (`M README.md`). */
export function trackedChanges(cwd: string, env: NodeJS.ProcessEnv): string[] {
  const status = runCommand('git', ['status', '--porcelain', '--untracked-files=no'], { cwd, env });
  return status.stdout
    .split('\n')
    .filter((line) => line !== '')
    // Porcelain lines are a two-column status, a space, then the path.
    .map((line) => `${line.slice(0, 2).trim()} ${line.slice(3)}`);
}

export function normalizeBranch(ref: string | null | undefined): string | null {
  if (ref === null || ref === undefined || ref === '') {
    return null;
  }
  return (
    ref
      .replace(/^refs\/remotes\/[^/]+\//, '')
      .replace(/^refs\/heads\//, '')
      .replace(/^refs\/tags\//, '')
      .replace(/^origin\//, '') || null
  );
}
