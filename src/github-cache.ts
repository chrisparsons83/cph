import { GithubRateLimited, blockedUntil } from './gh.js';
import {
  readIssueByNumber,
  readIssueContent,
  readIssuesByNumber,
  readOpenIssues,
  readSubIssueOrder,
  type Issue,
  type IssueContent,
} from './issues.js';
import { readOutsidePrs, type OutsidePrRead } from './outside-prs.js';
import { prKey, readPrFacts, type PrFacts, type PrRef } from './pr-readiness.js';

/** How long `cph ui` reuses what it read from GitHub, unless `CPH_GITHUB_CACHE_MS` says otherwise. */
export const DEFAULT_GITHUB_CACHE_MS = 300_000;

/** The longest a PR readiness read is reused, since CI and reviews move faster than the rest. */
export const PR_FACTS_CACHE_MS = 60_000;

/** `CPH_GITHUB_CACHE_MS`: milliseconds, 0 for no caching; unset, blank or invalid means the default. */
export function githubCacheMs(env: NodeJS.ProcessEnv): number {
  const configured = env['CPH_GITHUB_CACHE_MS'];
  if (configured === undefined || configured.trim() === '') return DEFAULT_GITHUB_CACHE_MS;
  const value = Number(configured);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_GITHUB_CACHE_MS;
}

interface Entry {
  value: unknown;
  expiresAt: number;
  /** When it was read. */
  readAt: number;
}

/** The key the Outside PRs list is kept under; it spans every Project, so no repo starts it. */
const OUTSIDE_PRS = '\0outside-prs';

/**
 * What `cph ui` has read from GitHub for the board and the Ticket detail page, in memory: each Project's
 * open-issue list, closed-issue lookup and sub-issue order, and each Ticket's issue content. An
 * entry is reused for `CPH_GITHUB_CACHE_MS`, and what a PR's readiness is judged from for at most
 * `PR_FACTS_CACHE_MS`. A write cph made, or a Refresh, expires what it affects; an expired entry
 * still answers while GitHub is being left alone after a rate limit.
 * A cache made fresh is empty, so reading through one that is thrown away is just reading.
 */
export class GithubCache {
  private readonly entries = new Map<string, Entry>();

  openIssues(repo: string, env: NodeJS.ProcessEnv, cwd: string): Issue[] {
    return this.read(env, `${repo}\0open`, () => readOpenIssues(repo, env, cwd));
  }

  /** Whatever state each number is in, as one batched read; a failed read (nothing back) isn't kept. */
  issuesByNumber(repo: string, numbers: readonly number[], env: NodeJS.ProcessEnv, cwd: string): Map<number, Issue> {
    return this.read(env, `${repo}\0closed\0${sorted(numbers)}`, () => readIssuesByNumber(repo, numbers, env, cwd), (found) => found.size > 0);
  }

  subIssueOrder(repo: string, containers: readonly number[], env: NodeJS.ProcessEnv, cwd: string): Map<number, number[]> {
    return this.read(env, `${repo}\0order\0${sorted(containers)}`, () => readSubIssueOrder(repo, containers, env, cwd), (found) => found.size > 0);
  }

  issueByNumber(repo: string, number: number, env: NodeJS.ProcessEnv, cwd: string): Issue | null {
    return this.read(env, `${repo}\0issue\0${number}`, () => readIssueByNumber(repo, number, env, cwd), (found) => found !== null);
  }

  /** The Ticket detail page's issue content; a different set of Attempt PRs is a different read. */
  issueContent(repo: string, number: number, env: NodeJS.ProcessEnv, cwd: string, prNumbers: readonly number[]): IssueContent {
    return this.read(env, `${repo}\0content\0${number}\0${sorted(prNumbers)}`, () => readIssueContent(repo, number, env, cwd, prNumbers));
  }

  /**
   * What GitHub says of each of `prs`, by `prKey`, for `repo`'s board; one it didn't answer for is
   * left out. Once any is unread or too old, all are asked for again in one call. Never throws.
   */
  prFacts(repo: string, prs: readonly PrRef[], env: NodeJS.ProcessEnv, cwd: string): Map<string, PrFacts> {
    const found = new Map<string, PrFacts>();
    if (prs.length === 0) {
      return found;
    }
    const ttl = Math.min(PR_FACTS_CACHE_MS, githubCacheMs(env));
    // Kept under the Project's prefix, so its Refresh expires a PR in another repo too.
    const keys = prs.map((pr) => ({ id: prKey(pr), key: `${repo}\0readiness\0${prKey(pr)}` }));
    const kept = new Map(keys.map(({ key }) => [key, this.kept(key, ttl)]));
    let heldOff = blockedUntil(env) !== null;
    let answer: Map<string, PrFacts | null> | null = null;
    if (!heldOff && ![...kept.values()].every(isFresh)) {
      try {
        answer = readPrFacts(prs, env, cwd);
      } catch (error) {
        heldOff = error instanceof GithubRateLimited;
      }
    }
    for (const { id, key } of keys) {
      const entry = kept.get(key);
      let facts: PrFacts | null = null;
      if (answer?.has(id)) {
        facts = answer.get(id) ?? null;
        this.keep(key, facts, ttl);
      } else if (entry !== undefined && (heldOff || isFresh(entry))) {
        // While GitHub is left alone the last read still answers.
        facts = entry.value as PrFacts | null;
      }
      if (facts !== null) {
        found.set(id, facts);
      }
    }
    return found;
  }

  /**
   * Every Outside PR across the Projects, as one search. A read older than `staleBefore` (an ISO
   * time: the newest Walkthrough's end) is made again, so a review just posted moves its row.
   */
  outsidePrs(repos: readonly string[], env: NodeJS.ProcessEnv, cwd: string, staleBefore: string | null = null): OutsidePrRead {
    const key = `${OUTSIDE_PRS}\0${[...repos].sort().join(',')}`;
    const entry = this.entries.get(key);
    if (entry !== undefined && staleBefore !== null && entry.readAt < Date.parse(staleBefore)) {
      entry.expiresAt = 0;
    }
    return this.read(env, key, () => readOutsidePrs(repos, env, cwd));
  }

  /** The PRs page's Refresh: the Outside PRs list is read again. */
  expireOutsidePrs(): void {
    this.expire(OUTSIDE_PRS);
  }

  /** A Refresh: everything read for the Project is read again. */
  expireRepo(repo: string): void {
    this.expire(`${repo}\0`);
  }

  /** A write to the Project's issues: its open-issue list is read again. */
  expireIssueList(repo: string): void {
    this.expire(`${repo}\0open`);
  }

  /** A write to one Ticket's issue: its content and its own read are read again, and the Project's open-issue list too. */
  expireTicket(repo: string, number: number): void {
    this.expire(`${repo}\0content\0${number}\0`);
    this.expire(`${repo}\0issue\0${number}`);
    this.expireIssueList(repo);
  }

  private expire(prefix: string): void {
    for (const [key, entry] of this.entries) {
      if (key.startsWith(prefix)) {
        entry.expiresAt = 0;
      }
    }
  }

  private read<T>(env: NodeJS.ProcessEnv, key: string, load: () => T, keep: (value: T) => boolean = () => true): T {
    const ttl = githubCacheMs(env);
    const entry = this.kept(key, ttl);
    if (entry !== undefined && (isFresh(entry) || blockedUntil(env) !== null)) {
      return entry.value as T;
    }
    let value: T;
    try {
      value = load();
    } catch (error) {
      // GitHub said to stop: the last read is better than none.
      if (entry !== undefined && error instanceof GithubRateLimited) {
        return entry.value as T;
      }
      throw error;
    }
    if (keep(value)) {
      this.keep(key, value, ttl);
    }
    return value;
  }

  /** The entry under `key`, fresh or not; none with caching off. */
  private kept(key: string, ttl: number): Entry | undefined {
    return ttl === 0 ? undefined : this.entries.get(key);
  }

  /** Keeps `value` under `key` for `ttl`; nothing with caching off. */
  private keep(key: string, value: unknown, ttl: number): void {
    if (ttl > 0) {
      const now = Date.now();
      this.entries.set(key, { value, expiresAt: now + ttl, readAt: now });
    }
  }
}

function isFresh(entry: Entry | undefined): boolean {
  return entry !== undefined && entry.expiresAt > Date.now();
}

function sorted(numbers: readonly number[]): string {
  return [...numbers].sort((left, right) => left - right).join(',');
}
