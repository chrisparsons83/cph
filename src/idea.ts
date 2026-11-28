import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CphError } from './errors.js';
import { captureCommand, runCommand, tryRunCommand } from './exec.js';

/** The triage role (see docs/agents/triage-labels.md) a New idea's issue starts in. */
const LABEL = 'needs-triage';

/** The first `gh` with `issue create --attach`. */
const MIN_ATTACH_GH = { major: 2, minor: 99 };

export interface Attachment {
  /** The file's own name, with no directory. */
  name: string;
  data: Buffer;
}

/** One attachment and the temp file holding it, which `gh` uploads together. */
interface WrittenAttachment {
  attachment: Attachment;
  path: string;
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
  if (Number(major) < MIN_ATTACH_GH.major || (Number(major) === MIN_ATTACH_GH.major && Number(minor) < MIN_ATTACH_GH.minor)) {
    throw new CphError(
      `attaching files needs gh ${MIN_ATTACH_GH.major}.${MIN_ATTACH_GH.minor} or newer, and this machine has gh ${version}; upgrade gh, or remove the attachments`,
    );
  }
}

/** One directory each, so files that share a name (every pasted screenshot) keep it. */
function writeAttachments(directory: string, attachments: readonly Attachment[]): WrittenAttachment[] {
  return attachments.map((attachment, index) => {
    const own = join(directory, String(index));
    mkdirSync(own);
    const path = join(own, attachment.name);
    writeFileSync(path, attachment.data);
    return { attachment, path };
  });
}

function fileIssue(idea: Idea, written: readonly WrittenAttachment[], options: IdeaOptions): CreatedIdea {
  const ghOptions = { cwd: options.cwd, env: options.env, timeoutMs: 60_000 };
  // `--label` fails on a label the repo doesn't have yet. gh refuses to create one that
  // already exists, which is fine.
  tryRunCommand('gh', ['label', 'create', LABEL, '--repo', idea.repo], ghOptions);
  const result = captureCommand(
    'gh',
    [
      'issue', 'create', '--repo', idea.repo, '--title', idea.title, '--body', idea.description, '--label', LABEL,
      ...written.flatMap(({ path }) => ['--attach', path]),
    ],
    // A video near GitHub's limit takes minutes to upload.
    { ...ghOptions, timeoutMs: 10 * 60_000 },
  );
  // Whatever the exit status, a printed URL means the issue exists: calling that an error would
  // invite a second one.
  const created = /(https:\/\/\S+\/issues\/(\d+))/.exec(result.stdout);
  if (created === null) {
    throw new CphError(`gh could not create the issue: ${withAttachmentNames(result.stderr.trim(), written)}`);
  }
  const failed = result.status === 0 ? [] : failedNames(result.stderr, written);
  return { number: Number(created[2]), url: created[1]!, failed };
}

/**
 * `gh` uploads in order and stops at the first failure, naming that file, so it and every file
 * after it are missing. If it names none, no file can be said to have made it.
 */
function failedNames(stderr: string, written: readonly WrittenAttachment[]): string[] {
  const first = written.findIndex(({ path }) => stderr.includes(path));
  return written.slice(Math.max(first, 0)).map(({ attachment }) => attachment.name);
}

/** What `gh` said, with each temp path put back to the name the human knows the file by. */
function withAttachmentNames(text: string, written: readonly WrittenAttachment[]): string {
  return written.reduce((said, { attachment, path }) => said.replaceAll(path, attachment.name), text);
}
