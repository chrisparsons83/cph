import { CphError } from './errors.js';
import { runCommand } from './exec.js';
import { parseJsonOutput, record, stringOrNull } from './json.js';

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

  const cli = orcaCommand(env);
  const result = runCommand(cli, ['worktree', 'show', '--worktree', `id:${worktreeId}`, '--json'], {
    cwd,
    env,
  });

  const root = record(parseJsonOutput(result.stdout, `${cli} worktree show`));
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

/** An Orca repo whose remote is on GitHub: a project the page can show. */
export interface Project {
  /** Orca's repo id. */
  id: string;
  name: string;
  /** `owner/repo` on GitHub. */
  repo: string;
  /** The repo's main worktree, as Orca spells it; null when Orca gave none. */
  path: string | null;
}

/** `orca-ide repo list`, keeping only repos with a GitHub remote. */
export function listProjects(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Project[] {
  const cli = orcaCommand(env);
  const result = runCommand(cli, ['repo', 'list', '--json'], { cwd, env });
  const repos = record(record(parseJsonOutput(result.stdout, `${cli} repo list`))['result'])['repos'];
  if (!Array.isArray(repos)) {
    return [];
  }

  const projects: Project[] = [];
  for (const entry of repos) {
    const repo = record(entry);
    const id = stringOrNull(repo['id']);
    const slug = githubSlug(record(repo['gitRemoteIdentity']));
    if (id === null || slug === null) {
      continue;
    }
    projects.push({ id, name: stringOrNull(repo['displayName']) ?? slug, repo: slug, path: stringOrNull(repo['path']) });
  }
  return projects;
}

/** `owner/repo` from Orca's remote identity, or null when the remote isn't GitHub. */
function githubSlug(identity: Record<string, unknown>): string | null {
  const key = stringOrNull(identity['canonicalKey']);
  const fromKey = key?.match(/^github\.com\/([^/\s]+\/[^/\s]+)$/)?.[1];
  if (fromKey !== undefined) {
    return fromKey;
  }
  const url = stringOrNull(identity['remoteUrl']);
  const fromUrl = url?.match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/)?.[1];
  return fromUrl ?? null;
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

  const issue = record(parseJsonOutput(result.stdout, `gh issue view ${number}`));
  const title = typeof issue['title'] === 'string' ? issue['title'] : '';
  const body = typeof issue['body'] === 'string' ? issue['body'] : '';
  const updatedAt = typeof issue['updatedAt'] === 'string' ? issue['updatedAt'] : '';
  return { title, body, updatedAt, labels: labelNames(issue['labels']) };
}

/** Label names from `gh --json labels`, which gives objects with a `name`. */
export function labelNames(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((label) => (typeof label === 'string' ? label : String(record(label)['name'] ?? '')))
    .filter((label) => label !== '');
}

/** The Orca CLI, which Orca names in `ORCA_CLI_COMMAND` inside its terminals. */
export function orcaCommand(env: NodeJS.ProcessEnv): string {
  return env['ORCA_CLI_COMMAND']?.trim() || 'orca-ide';
}

/**
 * A path Orca gave, as this machine sees it. Orca on Windows names WSL folders by their UNC
 * path (`\\wsl.localhost\<distro>\home\...`), which is `/home/...` from inside WSL.
 */
export function localPath(path: string): string {
  const unc = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.*)?$/i.exec(path);
  if (unc === null) {
    return path;
  }
  return (unc[1] ?? '\\').replaceAll('\\', '/');
}

/** A GitHub `owner/repo`. */
export function isRepoSlug(value: string): boolean {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value);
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
