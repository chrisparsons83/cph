import { CphError } from './errors.js';
import { tryRunCommand } from './exec.js';
import { record, stringOrNull } from './json.js';
import { parseJsonLines, type TranscriptFile } from './transcripts.js';

/**
 * Which of an Attempt's commits are Harness commits and which are Hand commits. A commit counts as
 * the Harness's when its SHA appears in the output of a `git commit` call in the transcript, or it
 * is dated while one of the Harness's commit-making git calls ran. Matching only by its subject, in
 * such a call's output or command, is a guess, so it is flagged.
 */

export interface Commit {
  sha: string;
  message: string;
  /** The committer date, ISO 8601; null when the source gave none. */
  committedAt: string | null;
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

/**
 * A git subcommand run anywhere in a shell command, such as after `cd x && …`, with any of git's
 * own options before it (`git -C <path> commit`).
 */
function gitRunning(subcommands: string): RegExp {
  // A backslash before a line break carries the command on to the next line.
  const space = String.raw`(?:\s|\\\r?\n)+`;
  // One shell word, which may be quoted only in part, as in `user.name='A B'`.
  const value = String.raw`(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|[^\s"'\\])+`;
  const option = `(?:(?:-C|-c|--git-dir|--work-tree)${space}${value}|--?[\\w-]+(?:=${value})?)`;
  return new RegExp(`\\bgit(?:${space}${option})*${space}(?:${subcommands})(?![\\w-])`);
}

const GIT_COMMIT = gitRunning('commit');
/** The subcommands that can make a commit. */
const GIT_COMMIT_MAKING = gitRunning('commit|merge|pull|rebase|cherry-pick|revert|am');

/** One of the Harness's shell calls that ran a commit-making git command. */
export interface GitCall {
  command: string;
  /** It ran `git commit`, so what it printed, and its command, say which commits it made. */
  isCommit: boolean;
  /** What the call printed; `''` for a quiet one or one with no result. */
  output: string;
  /**
   * While the call ran, in epoch ms: a commit dated inside it was made by it. The start is
   * rounded down to the second, as git dates commits to the second. Null with no result.
   */
  window: { from: number; to: number } | null;
}

/** The commit-making git calls in the Attempt's or Review's transcripts. */
export function readGitCalls(files: readonly TranscriptFile[]): GitCall[] {
  const calls = new Map<string, { command: string; output: string; from: number; to: number }>();

  const begin = (callId: string | null, command: unknown, at: number): void => {
    if (typeof command !== 'string' || !GIT_COMMIT_MAKING.test(command) || callId === null || calls.has(callId)) {
      return;
    }
    calls.set(callId, { command, output: '', from: at, to: Number.NaN });
  };

  const result = (callId: string | null, text: string, at: number): void => {
    const call = callId === null ? undefined : calls.get(callId);
    if (call === undefined) return;
    if (Number.isNaN(call.to)) call.to = at;
    if (text !== '') call.output = call.output === '' ? text : `${call.output}\n${text}`;
  };

  for (const file of files) {
    for (const row of parseJsonLines(file.content)) {
      // Claude Code stamps a row with an ISO `timestamp`, dsh with an epoch-ms `time`.
      const at = typeof row['time'] === 'number' ? row['time'] : Date.parse(String(row['timestamp']));
      if (row['type'] === 'assistant') {
        for (const block of toolUseBlocks(row)) {
          begin(block.id, block.input['command'], at);
        }
      } else if (row['type'] === 'user') {
        for (const block of toolResultBlocks(row)) {
          result(block.toolUseId, block.text, at);
        }
      } else if (row['type'] === 'tool/call') {
        const data = record(row['data']);
        const args = parseArguments(data['arguments']);
        begin(stringOrNull(data['callId']), args?.['command'] ?? data['command'], at);
      } else if (row['type'] === 'tool/result') {
        const data = record(row['data']);
        const message = record(data['message']);
        const callId =
          stringOrNull(data['toolCallId']) ??
          stringOrNull(message['toolCallId']) ??
          stringOrNull(record(message['source'])['callId']);
        result(callId, contentText(message['content']), at);
      }
    }
  }
  return [...calls.values()].map(({ command, output, from, to }) => ({
    command,
    isCommit: GIT_COMMIT.test(command),
    output,
    window: Number.isNaN(from) || Number.isNaN(to) ? null : { from: Math.floor(from / 1000) * 1000, to },
  }));
}

/**
 * Local commits between the Attempt's base and its branch, newest first as `git log` gives them;
 * null when git can't list them, such as once the worktree is gone.
 */
export function localCommits(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  baseSha: string;
  branch: string;
}): Commit[] | null {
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
  return (logCommits(['HEAD', '--not', ...known], options) ?? []).map((commit) => ({
    sha: commit.sha,
    subject: subjectOf(commit.message) ?? '',
  }));
}

function logCommits(revisions: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Commit[] | null {
  const field = '\x1f';
  const end = '\x1e';
  const result = tryRunCommand('git', ['log', `--format=%H${field}%cI${field}%B${end}`, ...revisions], {
    cwd: options.cwd,
    env: options.env,
  });
  if (result === null) {
    return null;
  }

  const commits: Commit[] = [];
  for (const chunk of result.stdout.split(end)) {
    const text = chunk.trim();
    if (text === '') continue;
    const [sha = '', committedAt = '', ...message] = text.split(field);
    if (sha.trim() !== '') {
      commits.push({ sha: sha.trim(), message: message.join(field).trim(), committedAt: committedAt || null });
    }
  }
  return commits;
}

/** The branch's commits, from the PR's list or the worktree's `git log`. */
export interface ListedCommits {
  commits: readonly Commit[];
  /** A PR's list is in branch order, so it can be split by position. */
  oldestFirst: boolean;
}

/**
 * Splits a commit list at a Review's start: `before` holds the commits up to `head` (the
 * Attempt's), `after` the rest (the Review's). A list that is `oldestFirst`, as a PR's is, and
 * holds `head` is split there by position. Otherwise git in the worktree says which commits `head`
 * reaches; one the worktree doesn't have can't be placed, so it goes to `after` and `unknown` says
 * the split is a guess.
 */
export function splitAtHead(
  { commits, oldestFirst }: ListedCommits,
  options: { cwd: string; env: NodeJS.ProcessEnv; head: string },
): { before: Commit[]; after: Commit[]; unknown: boolean } {
  const at = oldestFirst ? commits.findIndex((commit) => commit.sha === options.head) : -1;
  if (at !== -1) {
    return { before: commits.slice(0, at + 1), after: commits.slice(at + 1), unknown: false };
  }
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
  calls: readonly GitCall[],
  handoff: readonly HandoffCommit[] = [],
): ObservedCommits {
  const harness: string[] = [];
  const hand: string[] = [];
  let uncertain = false;
  // Only a `git commit` call's output counts: a pull or merge prints commits others made.
  const commitCalls = calls.filter((call) => call.isCommit);

  for (const commit of commits) {
    const sha = commit.sha.trim();
    if (sha === '' || handoff.some((given) => given.sha === sha)) continue;

    if (commitCalls.some((call) => namesSha(call.output, sha)) || calls.some((call) => ranAt(call, commit.committedAt))) {
      harness.push(sha);
      continue;
    }

    // A rewritten SHA (after a rebase or amend) still leaves the message in the old output, and a
    // commit made after its call's window, or by a quiet call, in the command that wrote it.
    const subject = subjectOf(commit.message);
    if (subject !== null && commitCalls.some((call) => call.output.includes(subject) || call.command.includes(subject))) {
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

/** Whether a commit with this committer date was made while the call ran. */
function ranAt(call: GitCall, committedAt: string | null): boolean {
  const at = committedAt === null ? Number.NaN : Date.parse(committedAt);
  return call.window !== null && at >= call.window.from && at <= call.window.to;
}

/**
 * A certain split recorded earlier, for commits that can no longer be listed or placed: each is
 * classified again when `known` still has its date and message, else kept as recorded. One that
 * could now only be guessed at is kept as recorded too, so the split stays certain.
 */
export function reclassifyCommits(
  recorded: ObservedCommits,
  known: readonly Commit[],
  calls: readonly GitCall[],
  handoff: readonly HandoffCommit[] = [],
): ObservedCommits {
  const result: ObservedCommits = { harness: [], hand: [], uncertain: false };
  for (const side of ['harness', 'hand'] as const) {
    for (const sha of recorded[side]) {
      const commit = known.find((candidate) => candidate.sha === sha);
      if (commit === undefined) {
        result[side].push(sha);
        continue;
      }
      const again = classifyCommits([commit], calls, handoff);
      if (again.uncertain) {
        result[side].push(sha);
        continue;
      }
      result.harness.push(...again.harness);
      result.hand.push(...again.hand);
    }
  }
  return result;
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
