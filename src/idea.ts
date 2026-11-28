import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CphError } from './errors.js';
import { captureCommand, runCommand, tryRunCommand } from './exec.js';

/** The triage role (see docs/agents/triage-labels.md) a New idea's issue starts in. */
const LABEL = 'needs-triage';

/** The first `gh` with `issue create --attach`. */
const ATTACH_GH = { major: 2, minor: 99 };

export interface Attachment {
  /** The file's own name, with no directory. */
  name: string;
  data: Buffer;
}

export interface Idea {
  repo: string;
  title: string;
  description: string;
  attachments: Attachment[];
}

export interface CreatedIdea {
  number: number;
  url: string;
  /** The names of the attachments the issue was created without. */
  failed: string[];
}

export interface IdeaOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/**
 * Creates a New idea's issue through `gh`, its attachments appended after the description. It
 * starts no Planning session and costs no tokens, so nothing is written to the event log.
 */
export function createIdea(idea: Idea, options: IdeaOptions): CreatedIdea {
  if (idea.attachments.length > 0) {
    requireAttachingGh(options);
  }
  const directory = mkdtempSync(join(tmpdir(), 'cph-idea-'));
  try {
    return fileIssue(idea, writeAttachments(directory, idea.attachments), options);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** An older `gh` only says `--attach` is an unknown flag, so the version is checked and named. */
function requireAttachingGh(options: IdeaOptions): void {
  const { stdout } = runCommand('gh', ['--version'], { cwd: options.cwd, env: options.env });
  const [, version, major, minor] = /((\d+)\.(\d+)\.\d+)/.exec(stdout) ?? [];
  // A version that can't be read is left for `gh` itself to accept or refuse.
  if (version === undefined) {
    return;
  }
  if (Number(major) < ATTACH_GH.major || (Number(major) === ATTACH_GH.major && Number(minor) < ATTACH_GH.minor)) {
    throw new CphError(
      `attaching files needs gh ${ATTACH_GH.major}.${ATTACH_GH.minor} or newer, and this machine has gh ${version}; upgrade gh, or remove the attachments`,
    );
  }
}

/** One directory each, so files that share a name (every pasted screenshot) keep it. */
function writeAttachments(directory: string, attachments: readonly Attachment[]): string[] {
  return attachments.map(({ name, data }, index) => {
    const own = join(directory, String(index));
    mkdirSync(own);
    const path = join(own, name);
    writeFileSync(path, data);
    return path;
  });
}

function fileIssue(idea: Idea, files: readonly string[], options: IdeaOptions): CreatedIdea {
  const ghOptions = { cwd: options.cwd, env: options.env, timeoutMs: 60_000 };
  // `--label` fails on a label the repo doesn't have yet. gh refuses to create one that
  // already exists, which is fine.
  tryRunCommand('gh', ['label', 'create', LABEL, '--repo', idea.repo], ghOptions);
  const result = captureCommand(
    'gh',
    [
      'issue', 'create', '--repo', idea.repo, '--title', idea.title, '--body', idea.description, '--label', LABEL,
      ...files.flatMap((file) => ['--attach', file]),
    ],
    // A video near GitHub's limit takes minutes to upload.
    { ...ghOptions, timeoutMs: 10 * 60_000 },
  );
  // Whatever the exit status, a printed URL means the issue exists: calling that an error would
  // invite a second one.
  const created = /(https:\/\/\S+\/issues\/(\d+))/.exec(result.stdout);
  if (created === null) {
    throw new CphError(`gh could not create the issue: ${withFileNames(result.stderr.trim(), idea.attachments, files)}`);
  }
  const failed = result.status === 0 ? [] : failedNames(result.stderr, idea.attachments, files);
  return { number: Number(created[2]), url: created[1]!, failed };
}

/**
 * `gh` uploads in order and stops at the first failure, naming that file, so it and every file
 * after it are missing. If it names none, no file can be said to have made it.
 */
function failedNames(stderr: string, attachments: readonly Attachment[], files: readonly string[]): string[] {
  const first = files.findIndex((file) => stderr.includes(file));
  return attachments.slice(Math.max(first, 0)).map(({ name }) => name);
}

/** What `gh` said, with each temp path put back to the name the human knows the file by. */
function withFileNames(text: string, attachments: readonly Attachment[], files: readonly string[]): string {
  return files.reduce((said, file, index) => said.replaceAll(file, attachments[index]!.name), text);
}
