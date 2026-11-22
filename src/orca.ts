import { CphError } from './errors.js';
import { runCommand } from './exec.js';

export interface WorktreeInfo {
  id: string | null;
  path: string | null;
  branch: string | null;
  baseRef: string | null;
  projectId: string | null;
  linkedIssue: number | null;
}

export interface IssueSpec {
  title: string;
  body: string;
  updatedAt: string;
  labels: string[];
}

/**
 * `orca-ide worktree show` is where the wrapper learns which Ticket it is for. Returns null
 * outside Orca (no `ORCA_WORKTREE_ID`), which makes the wrapper pass straight through.
 */
export function readWorktree(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): WorktreeInfo | null {
  const worktreeId = env['ORCA_WORKTREE_ID']?.trim();
  if (!worktreeId) {
    return null;
  }

  const cli = env['ORCA_CLI_COMMAND']?.trim() || 'orca-ide';
  const result = runCommand(cli, ['worktree', 'show', '--worktree', `id:${worktreeId}`, '--json'], {
    cwd,
    env,
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new CphError(`${cli} worktree show did not return JSON`);
  }

  const root = record(parsed);
  const resultRecord = record(root['result']);
  const worktree = record(resultRecord['worktree'] ?? root['worktree'] ?? root);

  return {
    id: stringOrNull(worktree['id']),
    path: stringOrNull(worktree['path']),
    branch: stringOrNull(worktree['branch']),
    baseRef: stringOrNull(worktree['baseRef']),
    projectId: stringOrNull(worktree['projectId']),
    linkedIssue: issueNumber(worktree['linkedIssue']),
  };
}

/** `github:owner/repo` from Orca, falling back to `gh repo view` from the worktree. */
export function resolveRepo(
  worktree: WorktreeInfo | null,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): string {
  const projectId = worktree?.projectId ?? '';
  const providerless = projectId.replace(/^[a-z]+:/i, '');
  if (isRepoSlug(providerless)) {
    return providerless;
  }

  const result = runCommand(
    'gh',
    ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'],
    { cwd, env },
  );
  const repo = result.stdout.trim();
  if (!isRepoSlug(repo)) {
    throw new CphError(`could not work out the repo (gh said "${repo}")`);
  }
  return repo;
}

export function readIssue(
  repo: string,
  number: number,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): IssueSpec {
  const result = runCommand(
    'gh',
    ['issue', 'view', String(number), '--repo', repo, '--json', 'title,body,updatedAt,labels'],
    { cwd, env },
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new CphError(`gh issue view ${number} did not return JSON`);
  }

  const issue = record(parsed);
  const title = typeof issue['title'] === 'string' ? issue['title'] : '';
  const body = typeof issue['body'] === 'string' ? issue['body'] : '';
  const updatedAt = typeof issue['updatedAt'] === 'string' ? issue['updatedAt'] : '';
  const labels = Array.isArray(issue['labels'])
    ? issue['labels'].map((label) =>
        typeof label === 'string' ? label : String(record(label)['name'] ?? ''),
      )
    : [];

  return { title, body, updatedAt, labels: labels.filter((label) => label !== '') };
}

function isRepoSlug(value: string): boolean {
  return /^[^/\s]+\/[^/\s]+$/.test(value);
}

function issueNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return Number(value);
  }
  return null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
