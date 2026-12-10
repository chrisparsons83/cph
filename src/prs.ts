import { existsSync } from 'node:fs';

import type { Commit } from './commits.js';
import { tryRunCommand } from './exec.js';
import { record, stringOrNull } from './json.js';
import { parseJsonLines, type TranscriptFile } from './transcripts.js';

/**
 * The Attempt's pull request, found through Claude's `pr-link` record first and `gh pr list
 * --head <branch> --state all` otherwise, then refreshed from GitHub on every sweep.
 */

export interface PrSnapshot {
  url: string | null;
  number: number | null;
  /** `open`, `merged` or `closed`, lowercased; null when GitHub could not be asked. */
  state: string | null;
  mergedAt: string | null;
  mergeSha: string | null;
}

/** The PR found for an Attempt, and its commit list when GitHub returned one. */
export interface PrLookup {
  pr: PrSnapshot;
  /** Null when GitHub gave no commit list, so the local branch must be read instead. */
  commits: Commit[] | null;
}

/** The fields every `gh pr` call asks for, in the shape `gh` returns them. */
const PR_FIELDS = 'number,url,state,mergedAt,mergeCommit,commits';

export interface FindPrOptions {
  repo: string | null;
  branch: string | null;
  files: readonly TranscriptFile[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** The PR's number, URL and repository, as Claude Code records it when a PR is opened. */
interface PrLink {
  number: number;
  url: string | null;
  repository: string | null;
}

export function findPr(options: FindPrOptions): PrLookup | null {
  const cwd = existsSync(options.cwd) ? options.cwd : process.cwd();
  const link = readPrLink(options.files);
  const repo = link?.repository ?? options.repo;

  if (link !== null) {
    const viewed = gh(cwd, options.env, [
      'pr',
      'view',
      String(link.number),
      ...(repo === null ? [] : ['--repo', repo]),
      '--json',
      PR_FIELDS,
    ]);
    const parsed = viewed === null ? null : parseOne(viewed);
    if (parsed !== null) {
      return parsed;
    }
    // GitHub was unreachable: keep what the transcript knew, without guessing a state.
    return {
      pr: { url: link.url, number: link.number, state: null, mergedAt: null, mergeSha: null },
      commits: null,
    };
  }

  if (options.branch === null) {
    return null;
  }
  const listed = gh(cwd, options.env, [
    'pr',
    'list',
    '--head',
    options.branch,
    '--state',
    'all',
    ...(options.repo === null ? [] : ['--repo', options.repo]),
    '--json',
    PR_FIELDS,
  ]);
  if (listed === null) {
    return null;
  }
  return preferredPr(parseMany(listed));
}

/** Whether Claude Code recorded opening a PR in any of these transcripts. */
export function hasPrLink(files: readonly TranscriptFile[]): boolean {
  return readPrLink(files) !== null;
}

/** Reads the newest `pr-link` record from the Attempt's transcripts. */
function readPrLink(files: readonly TranscriptFile[]): PrLink | null {
  let found: { link: PrLink; at: string } | null = null;
  for (const file of files) {
    for (const row of parseJsonLines(file.content)) {
      if (row['type'] !== 'pr-link') continue;
      const link = prLinkFrom(row);
      if (link === null) continue;
      const at = typeof row['timestamp'] === 'string' ? row['timestamp'] : '';
      if (found === null || at >= found.at) {
        found = { link, at };
      }
    }
  }
  return found?.link ?? null;
}

function prLinkFrom(row: Record<string, unknown>): PrLink | null {
  const number = typeof row['prNumber'] === 'number' ? row['prNumber'] : null;
  if (number === null || !Number.isInteger(number) || number <= 0) {
    return null;
  }
  return {
    number,
    url: stringOrNull(row['prUrl']),
    repository: stringOrNull(row['prRepository']),
  };
}

/** Runs a `gh pr` command, returning its stdout or null when it could not answer. */
function gh(cwd: string, env: NodeJS.ProcessEnv, args: string[]): string | null {
  const result = tryRunCommand('gh', args, { cwd, env, timeoutMs: 60_000 });
  return result === null ? null : result.stdout;
}

function parseOne(text: string): PrLookup | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? prLookup(parsed) : null;
  } catch {
    return null;
  }
}

function parseMany(text: string): PrLookup[] {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((entry) => prLookup(entry)).filter((lookup): lookup is PrLookup => lookup !== null);
  } catch {
    return [];
  }
}

/** The first PR `gh pr list` gave, preferring one that is open or merged over an older closed one. */
function preferredPr(lookups: readonly PrLookup[]): PrLookup | null {
  if (lookups.length === 0) return null;
  return (
    lookups.find((lookup) => lookup.pr.state === 'open' || lookup.pr.state === 'merged') ?? lookups[0] ?? null
  );
}

function prLookup(value: unknown): PrLookup | null {
  const entry = record(value);
  const number = typeof entry['number'] === 'number' ? entry['number'] : null;
  if (number === null || !Number.isInteger(number)) {
    return null;
  }

  return {
    pr: {
      url: stringOrNull(entry['url']),
      number,
      state: typeof entry['state'] === 'string' ? entry['state'].toLowerCase() : null,
      mergedAt: stringOrNull(entry['mergedAt']),
      mergeSha: stringOrNull(record(entry['mergeCommit'])['oid']),
    },
    commits: commitsOf(entry['commits']),
  };
}

/** A PR's commits as `gh` lists them; null when the field wasn't returned. */
function commitsOf(value: unknown): Commit[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const commits: Commit[] = [];
  for (const item of value) {
    const entry = record(item);
    const sha = stringOrNull(entry['oid']);
    if (sha === null) continue;
    const message = joinMessage(stringOrNull(entry['messageHeadline']), stringOrNull(entry['messageBody']));
    commits.push({ sha, message });
  }
  return commits;
}

const ELLIPSIS = '\u2026';

/**
 * A commit's whole message from GitHub's headline and body. GitHub cuts a long subject short,
 * ending the headline with "…" and starting the body with "…" and the rest of the subject.
 */
function joinMessage(headline: string | null, body: string | null): string {
  if (headline?.endsWith(ELLIPSIS) && body?.startsWith(ELLIPSIS)) {
    return headline.slice(0, -1) + body.slice(1);
  }
  return [headline, body].filter((part) => part !== null && part !== '').join('\n\n');
}
