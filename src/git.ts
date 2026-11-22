import { CphError } from './errors.js';
import { tryRunCommand } from './exec.js';
import type { WorktreeInfo } from './orca.js';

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
