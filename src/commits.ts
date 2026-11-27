import { CphError } from './errors.js';
import { tryRunCommand } from './exec.js';
import { record, stringOrNull } from './json.js';
import { parseJsonLines, type TranscriptFile } from './transcripts.js';

/**
 * Which of an Attempt's commits are Harness commits and which are Hand commits. A commit counts as
 * the Harness's when its SHA, or its message, appears in the output of a `git commit` call in
 * the transcript. Matching only by message after a rebase is a guess, so it is flagged.
 */

export interface Commit {
  sha: string;
  message: string;
}

/** A commit that was on the branch before the Attempt started, so is never counted as its own. */
export interface HandoffCommit {
  sha: string;
  subject: string;
}

export interface ObservedCommits {
  /** Full SHAs, oldest first as the list/git log gave them. */
  harness: string[];
  hand: string[];
  /** At least one commit was matched by message rather than SHA, so the split may be wrong. */
  uncertain: boolean;
}

/** A `git commit` call in a shell command, including one inside `cd x && …`. */
const GIT_COMMIT = /\bgit\s+commit\b/;

/** The text each `git commit` call in the Attempt's transcripts printed. */
export function readGitCommitOutputs(files: readonly TranscriptFile[]): string[] {
  const outputs: string[] = [];
  const callIndex = new Map<string, number>();

  const begin = (callId: string | null, command: unknown): void => {
    if (typeof command !== 'string' || !GIT_COMMIT.test(command) || callId === null || callIndex.has(callId)) {
      return;
    }
    callIndex.set(callId, outputs.length);
    outputs.push('');
  };

  const result = (callId: string | null, text: string): void => {
    const index = callId === null ? undefined : callIndex.get(callId);
    if (index === undefined || text === '') return;
    outputs[index] = outputs[index] === '' ? text : `${outputs[index]}\n${text}`;
  };

  for (const file of files) {
    for (const row of parseJsonLines(file.content)) {
      if (row['type'] === 'assistant') {
        for (const block of toolUseBlocks(row)) {
          begin(block.id, block.input['command']);
        }
      } else if (row['type'] === 'user') {
        for (const block of toolResultBlocks(row)) {
          result(block.toolUseId, block.text);
        }
      } else if (row['type'] === 'tool/call') {
        const data = record(row['data']);
        const args = parseArguments(data['arguments']);
        begin(stringOrNull(data['callId']), args?.['command'] ?? data['command']);
      } else if (row['type'] === 'tool/result') {
        const data = record(row['data']);
        const message = record(data['message']);
        const callId =
          stringOrNull(data['toolCallId']) ??
          stringOrNull(message['toolCallId']) ??
          stringOrNull(record(message['source'])['callId']);
        result(callId, contentText(message['content']));
      }
    }
  }
  return outputs;
}

/** Local commits between the Attempt's base and its branch, newest first as `git log` gives them. */
export function localCommits(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  baseSha: string;
  branch: string;
}): Commit[] {
  return logCommits([`${options.baseSha}..${options.branch}`], options);
}

/**
 * The commits a reused worktree's branch already holds that none of the base refs has: what an
 * Attempt starting there is handed. Refs git can't resolve are left out; none at all is a
 * refusal, because an empty handoff would let those commits count as the Attempt's Hand commits.
 */
export function readHandoff(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  baseRefs: readonly string[];
}): HandoffCommit[] {
  const known = options.baseRefs.filter(
    (ref) => tryRunCommand('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], options) !== null,
  );
  if (known.length === 0) {
    throw new CphError(
      `cannot work out what ${options.cwd} already holds: no base ref (${options.baseRefs.join(', ') || 'none given'}) resolves`,
    );
  }
  return logCommits(['HEAD', '--not', ...known], options).map((commit) => ({
    sha: commit.sha,
    subject: subjectOf(commit.message) ?? '',
  }));
}

function logCommits(revisions: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Commit[] {
  const field = '\x1f';
  const end = '\x1e';
  const result = tryRunCommand('git', ['log', `--format=%H${field}%B${end}`, ...revisions], {
    cwd: options.cwd,
    env: options.env,
  });
  if (result === null) {
    return [];
  }

  const commits: Commit[] = [];
  for (const chunk of result.stdout.split(end)) {
    const text = chunk.trim();
    if (text === '') continue;
    const split = text.indexOf(field);
    if (split === -1) continue;
    const sha = text.slice(0, split).trim();
    if (sha !== '') {
      commits.push({ sha, message: text.slice(split + field.length).trim() });
    }
  }
  return commits;
}

/**
 * Splits a commit list at a Review's start: `before` holds the commits reachable from `head`
 * (the Attempt's), `after` the rest (the Review's). A commit the worktree doesn't have can't
 * be placed, so it goes to `after` and `unknown` says the split is a guess.
 */
export function splitAtHead(
  commits: readonly Commit[],
  options: { cwd: string; env: NodeJS.ProcessEnv; head: string },
): { before: Commit[]; after: Commit[]; unknown: boolean } {
  const before: Commit[] = [];
  const after: Commit[] = [];
  let unknown = false;
  for (const commit of commits) {
    const git = { cwd: options.cwd, env: options.env };
    if (tryRunCommand('git', ['cat-file', '-e', `${commit.sha}^{commit}`], git) === null) {
      unknown = true;
      after.push(commit);
    } else if (tryRunCommand('git', ['merge-base', '--is-ancestor', commit.sha, options.head], git) !== null) {
      before.push(commit);
    } else {
      after.push(commit);
    }
  }
  return { before, after, unknown };
}

/**
 * Splits a commit list into Harness commits and Hand commits. `handoff` commits were on the branch
 * before the Attempt started, so they are neither; one found only by its subject (rewritten since)
 * makes the split uncertain.
 */
export function classifyCommits(
  commits: readonly Commit[],
  outputs: readonly string[],
  handoff: readonly HandoffCommit[] = [],
): ObservedCommits {
  const harness: string[] = [];
  const hand: string[] = [];
  let uncertain = false;

  for (const commit of commits) {
    const sha = commit.sha.trim();
    if (sha === '' || handoff.some((given) => given.sha === sha)) continue;

    if (outputs.some((output) => namesSha(output, sha))) {
      harness.push(sha);
      continue;
    }

    // A rewritten SHA (after a rebase or amend) still leaves the message in the old output.
    const subject = subjectOf(commit.message);
    if (subject !== null && outputs.some((output) => output.includes(subject))) {
      harness.push(sha);
      uncertain = true;
      continue;
    }

    if (subject !== null && handoff.some((given) => given.subject === subject)) {
      uncertain = true;
      continue;
    }

    hand.push(sha);
  }

  return { harness, hand, uncertain };
}

/**
 * The output names the commit by its full SHA or an abbreviation of it. Git abbreviates to at
 * least 7 characters, and more in a big repo (`git log --oneline` there can print 8 or more).
 */
function namesSha(output: string, sha: string): boolean {
  const full = sha.toLowerCase();
  for (const match of output.matchAll(/(?<![0-9a-f])[0-9a-f]{7,40}(?![0-9a-f])/gi)) {
    if (full.startsWith(match[0].toLowerCase())) {
      return true;
    }
  }
  return false;
}

/** `git commit` prints the subject line, not the body. */
function subjectOf(message: string): string | null {
  const subject = message.split('\n', 1)[0]?.trim() ?? '';
  return subject === '' ? null : subject;
}

function toolUseBlocks(row: Record<string, unknown>): Array<{ id: string | null; input: Record<string, unknown> }> {
  const content = record(row['message'])['content'];
  if (!Array.isArray(content)) return [];
  const blocks: Array<{ id: string | null; input: Record<string, unknown> }> = [];
  for (const item of content) {
    const block = record(item);
    if (block['type'] !== 'tool_use') continue;
    blocks.push({ id: stringOrNull(block['id']), input: record(block['input']) });
  }
  return blocks;
}

function toolResultBlocks(row: Record<string, unknown>): Array<{ toolUseId: string | null; text: string }> {
  const content = record(row['message'])['content'];
  if (!Array.isArray(content)) return [];
  const blocks: Array<{ toolUseId: string | null; text: string }> = [];
  for (const item of content) {
    const block = record(item);
    if (block['type'] !== 'tool_result') continue;
    blocks.push({ toolUseId: stringOrNull(block['tool_use_id']), text: contentText(block['content']) });
  }
  return blocks;
}

/** A tool result's content: a string, or an array of text blocks. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((item) => {
      const block = record(item);
      return typeof block['text'] === 'string' ? block['text'] : '';
    })
    .filter((text) => text !== '')
    .join('\n');
}

function parseArguments(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null) {
    return record(value);
  }
  if (typeof value !== 'string') {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'object' && parsed !== null ? record(parsed) : null;
  } catch {
    return null;
  }
}
