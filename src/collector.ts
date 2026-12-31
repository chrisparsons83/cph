import { isDeepStrictEqual, parseArgs } from 'node:util';

import { claudeConfigDir, claudeConversations, claudeSessionId, readClaudeActivity } from './claude-transcripts.js';
import {
  classifyCommits,
  localCommits,
  readGitCalls,
  reclassifyCommits,
  splitAtHead,
  type Commit,
  type HandoffCommit,
  type ListedCommits,
  type ObservedCommits,
} from './commits.js';
import type { Harness } from './config.js';
import { messageOf } from './errors.js';
import { dshConversations, dshHome, readDshActivity } from './dsh-sessions.js';
import type { CommandContext } from './end-commands.js';
import { findPr, PrBatch, readPrLink, type PrHint, type PrLookup, type PrMode, type PrSnapshot } from './prs.js';
import { observeQuota, readSamples, spendsClaudeQuota, type ObservedQuota } from './quota.js';
import { project, type CertainSplit, type ProjectedAttempt, type ProjectedReview, type Projection, type AnyRecordedSession } from './projection.js';
import { EventStore, type StoredEvent } from './store.js';
import {
  standsAfterHuman,
  type ActivityWindow,
  withSuccessors,
  type HarnessActivity,
  type ReviewResult,
  type RouteDrift,
  type SavedConversation,
  type TokenBucket,
  type TranscriptFile,
} from './transcripts.js';

/** The collector source each Harness's snapshot names. */
const HARNESS_SOURCE: Record<Harness, string> = {
  'claude-code': 'claude-transcripts',
  'dsh-tui': 'dsh-sessions',
};

/** Bumped whenever what a snapshot holds, or how it is worked out, changes. */
export const COLLECTOR_VERSION = 8;

/** An Attempt that hasn't ended and has had no activity for this long needs `cph mark`. */
export const STALE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

export interface ObservedEvent {
  type: 'attempt.observed';
  attempt: string;
  collector: { version: number; sources: string[] };
  transcripts: Array<{ path: string; sha256: string; copiedTo: string; subagent: boolean }>;
  startedAt: string | null;
  lastActivityAt: string | null;
  humanTurns: number;
  commandTurns: number;
  followUpTurns: number;
  /** The Attempt branch's commits, split into Harness commits and Hand commits. */
  commits: ObservedCommits;
  /** The PR linked to the Attempt, or null while none is open. */
  pr: PrSnapshot | null;
  tokens: TokenBucket[];
  notionalCostUSD: number;
  routeDrift: RouteDrift[];
  /** The Claude quota across the Attempt; null for a Harness with no subscription quota. */
  quota: ObservedQuota | null;
}

/** What the collector saw of one Review, over the Review's own window. */
export interface ReviewObservedEvent {
  type: 'review.observed';
  review: string;
  collector: ObservedEvent['collector'];
  transcripts: ObservedEvent['transcripts'];
  startedAt: string | null;
  lastActivityAt: string | null;
  humanTurns: number;
  commandTurns: number;
  followUpTurns: number;
  /** The commits made since the Review started, split into the Review's Harness commits and Hand commits. */
  commits: ObservedCommits;
  tokens: TokenBucket[];
  notionalCostUSD: number;
  routeDrift: RouteDrift[];
  /** From the earliest assistant text with a `Review result: fixed N, judgement calls M` line; null when there is none. */
  reviewResult: ReviewResult | null;
  /** The Claude quota across the Review; null for a Harness with no subscription quota. */
  quota: ObservedQuota | null;
}

/**
 * What the collector saw of one Planning session, Retro session or Walkthrough: an Attempt's
 * snapshot without the commits, PR and Route drift, which mean nothing for a session on the fixed
 * Planning Route.
 */
export type SessionObservedEvent = { type: 'session.observed'; session: string } & SessionSnapshot;

/** The same snapshot of a Retro session. */
export type RetroObservedEvent = { type: 'retro.observed'; retro: string } & SessionSnapshot;

/** The same snapshot of a Walkthrough. */
export type WalkthroughObservedEvent = { type: 'walkthrough.observed'; walkthrough: string } & SessionSnapshot;

/** Any recorded session's snapshot. */
type AnySessionObserved = SessionObservedEvent | RetroObservedEvent | WalkthroughObservedEvent;

interface SessionSnapshot {
  collector: ObservedEvent['collector'];
  transcripts: ObservedEvent['transcripts'];
  startedAt: string | null;
  lastActivityAt: string | null;
  humanTurns: number;
  commandTurns: number;
  followUpTurns: number;
  tokens: TokenBucket[];
  notionalCostUSD: number;
  quota: ObservedQuota | null;
}

/** How one collection looks for the Attempt's PR. */
interface CollectOptions {
  /** The watcher only asks about a PR the transcript shows that the snapshot lacks. */
  mode: PrMode;
  /** The sweep's PRs, read together. */
  prs?: PrBatch;
  /** Watch only: what the Attempt's Review showed of its PR. */
  hint?: PrHint | null;
}

const SWEEP: CollectOptions = { mode: 'sweep' };
const WATCH: CollectOptions = { mode: 'watch' };

export interface SweepResult {
  /** Attempts, Reviews, Planning and Retro sessions and Walkthroughs that got a new snapshot; an unchanged one is not written again. */
  collected: string[];
  /** Not ended, and no activity for three days. */
  stale: Array<{ attempt: string; ticket: string; lastActivityAt: string }>;
}

/**
 * Collects every Attempt, Planning session, Retro session and Walkthrough that isn't Settled (or every one with `all`), then
 * lists the open Attempts that have gone quiet. With `repo`, only that Project's are looked at.
 * Claude Code and dsh-tui both have a collector.
 */
export function sweep(
  store: EventStore,
  env: NodeJS.ProcessEnv,
  options: { all?: boolean; repo?: string; prs?: PrBatch } = {},
): SweepResult {
  const now = new Date();
  const events = store.readEvents();
  // The whole log is still projected: another Project's start can end a window on a shared path.
  const projection = project(events);
  const result: SweepResult = { collected: [], stale: [] };
  const inScope = (item: { repo: string | null }): boolean => options.repo === undefined || item.repo === options.repo;
  const collecting = (attempt: ProjectedAttempt): boolean => options.all === true || !attempt.settled;
  // Every PR the sweep will ask about is read in one query per repo, before any snapshot is built.
  const prs = options.prs ?? new PrBatch(env);
  prefetchPrs(prs, projection, projection.attempts.filter((attempt) => inScope(attempt) && collecting(attempt)), env);
  const sweeping: CollectOptions = { mode: 'sweep', prs };

  for (const attempt of projection.attempts.filter(inScope)) {
    let lastActivityAt = lastActivity(attempt);
    if (collecting(attempt)) {
      const collected = collectAttempt(store, projection, attempt, env, sweeping);
      if (collected?.written === true) {
        result.collected.push(attempt.id);
      }
      lastActivityAt = collected?.snapshot.lastActivityAt ?? lastActivityAt;
      // A Review is collected for as long as its Attempt isn't Settled, as its Attempt is.
      if (attempt.review !== null && collectReview(store, projection, attempt.review, env, sweeping)?.written === true) {
        result.collected.push(attempt.review.id);
      }
    }
    if (attempt.open && now.getTime() - Date.parse(lastActivityAt) >= STALE_AFTER_MS) {
      result.stale.push({ attempt: attempt.id, ticket: attempt.ticket, lastActivityAt });
    }
  }
  for (const session of projection.recordedSessions.filter(inScope)) {
    if ((options.all === true || !session.settled) && collectSession(store, projection, session, env)?.written === true) {
      result.collected.push(session.id);
    }
  }
  return result;
}

/**
 * The watcher's pass while `cph ui` runs: collects only the in-flight Attempts and Reviews, by
 * the same path the sweep takes. A Review whose transcript shows its PR (Claude's `pr-link`
 * record, or the Review result lines on dsh, which has none) also gets its Attempt collected, so
 * the Attempt's PR snapshot moves the Ticket to PR open. One failure is logged and skipped.
 * Nothing Settled or ended is looked at, and no worktree is cleaned up.
 */
export function collectInFlight(
  store: EventStore,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): { collected: string[]; failed: string[] } {
  const projection = project(store.readEvents());
  const result = { collected: [] as string[], failed: [] as string[] };
  const attempt = (id: string): ProjectedAttempt | undefined => projection.attempts.find((candidate) => candidate.id === id);
  const guarded = (id: string, collect: () => boolean | undefined): void => {
    try {
      if (collect() === true) result.collected.push(id);
    } catch (error) {
      result.failed.push(id);
      log(`cph: collecting ${id} failed: ${messageOf(error)}`);
    }
  };

  for (const open of projection.attempts.filter((candidate) => candidate.open)) {
    guarded(open.id, () => collectAttempt(store, projection, open, env, WATCH)?.written);
  }
  for (const review of projection.reviews.filter((candidate) => candidate.open)) {
    // Claude's pr-link record, or the Review result lines (dsh has no pr-link), say a PR may be open.
    let hint: PrHint | null = null;
    guarded(review.id, () => {
      const collected = collectReview(store, projection, review, env, WATCH);
      if (collected !== null) {
        const link = readPrLink(collected.files);
        if (link !== null || collected.snapshot.reviewResult !== null) {
          hint = { number: link?.number ?? null, repository: link?.repository ?? null };
        }
      }
      return collected?.written;
    });
    const subject = attempt(review.attempt);
    if (hint !== null && subject !== undefined) {
      guarded(subject.id, () => collectAttempt(store, projection, subject, env, { ...WATCH, hint })?.written);
    }
  }
  return result;
}

/**
 * The ids of the in-flight Attempts and Reviews that are Finished: their Harness wrote its result
 * line after the human's last message. An Attempt also needs a commit of its own since its base.
 * Read from the live transcripts each time and never recorded; ended work is never in it. With `include`, only the work it
 * accepts is read. Work whose transcripts can't be read is simply not Finished.
 */
export function finishedWork(
  projection: Projection,
  env: NodeJS.ProcessEnv,
  include: (repo: string | null) => boolean = () => true,
): Set<string> {
  const finished = new Set<string>();
  const check = (id: string, read: () => boolean): void => {
    try {
      if (read()) finished.add(id);
    } catch {
      // Unreadable now; the next read tries again.
    }
  };
  for (const attempt of projection.attempts) {
    if (attempt.open && include(attempt.repo)) {
      check(attempt.id, () => attemptFinished(projection, attempt, env));
    }
    const { review } = attempt;
    if (review?.open === true && include(attempt.repo)) {
      check(review.id, () => reviewFinished(projection, review, env));
    }
  }
  return finished;
}

/** The same rule as `finishedWork`, for a Review whether or not it has ended. */
export function reviewFinished(projection: Projection, review: ProjectedReview, env: NodeJS.ProcessEnv): boolean {
  const activity = windowActivity(projection, review.id, review.started, review.route, env);
  return activity !== null && standsAfterHuman(activity.reviewResultAt, activity.lastHumanAt);
}

/** The same rule as `finishedWork`, for an Attempt whether or not it has ended. */
export function attemptFinished(projection: Projection, attempt: ProjectedAttempt, env: NodeJS.ProcessEnv): boolean {
  const activity = windowActivity(projection, attempt.id, attempt.started, attempt.route, env);
  if (activity === null || !standsAfterHuman(activity.implementResultAt, activity.lastHumanAt)) {
    return false;
  }
  const handoff = new Set(handoffOf(attempt.started).map((commit) => commit.sha));
  return (localCommitsFor(attempt, attempt.worktree, env) ?? []).some((commit) => !handoff.has(commit.sha));
}

/** What the Harness logged over one Attempt's or Review's window, read as the collector reads it. */
function windowActivity(
  projection: Projection,
  id: string,
  started: StoredEvent,
  route: ProjectedAttempt['route'] | null,
  env: NodeJS.ProcessEnv,
): HarnessActivity | null {
  const worktree = started['worktree'];
  if (route === null || (route.harness !== 'claude-code' && route.harness !== 'dsh-tui') || typeof worktree !== 'string') {
    return null;
  }
  const harness = route.harness;
  return readActivity(harness, claudeConfigDirFor(started, env), {
    worktree,
    from: new Date(started.ts),
    until: nextStartOnPath(projection, started, id, worktree),
    route,
  }, env);
}

/** The top-level conversations one record's Harness saved in its worktree, over the record's own window. */
export function conversationsOf(
  projection: Projection,
  { id, started, route }: { id: string; started: StoredEvent; route: ProjectedAttempt['route'] },
  env: NodeJS.ProcessEnv,
): SavedConversation[] {
  const worktree = started['worktree'];
  if (typeof worktree !== 'string') return [];
  const window = { worktree, from: new Date(started.ts), until: nextStartOnPath(projection, started, id, worktree) };
  switch (route.harness) {
    case 'claude-code':
      return claudeConversations({ ...window, home: claudeConfigDirFor(started, env) });
    case 'dsh-tui':
      return dshConversations({ ...window, home: dshHome(env) });
  }
}

/**
 * Collects one Attempt, Planning session, Retro session or Walkthrough by id, as the wrapper does right after
 * the end menu, or once a session's Harness exits.
 */
export function collectOne(
  store: EventStore,
  env: NodeJS.ProcessEnv,
  id: string,
): ObservedEvent | AnySessionObserved | null {
  const projection = project(store.readEvents());
  const attempt = projection.attempts.find((candidate) => candidate.id === id);
  if (attempt !== undefined) {
    return collectAttempt(store, projection, attempt, env, SWEEP)?.snapshot ?? null;
  }
  const session = projection.recordedSessions.find((candidate) => candidate.id === id);
  return session === undefined ? null : (collectSession(store, projection, session, env)?.snapshot ?? null);
}

/**
 * Writes a whole `session.observed` (or `retro.observed`) snapshot by the Attempt transcript rules
 * (from its start until the next Attempt, Review or session in that worktree), narrowed to the Claude session the
 * wrapper pinned: Triage shares the main worktree with sessions started there by hand. A session
 * started over with `/clear` gets a new ID, so what follows it is not counted unless the record was
 * resumed, when every conversation carried on from its own is. Nothing is written when the snapshot
 * matches the newest one.
 */
function collectSession(
  store: EventStore,
  projection: Projection,
  session: AnyRecordedSession,
  env: NodeJS.ProcessEnv,
): { snapshot: AnySessionObserved; written: boolean } | null {
  const harness = session.route?.harness;
  const worktree = session.worktree;
  if ((harness !== 'claude-code' && harness !== 'dsh-tui') || worktree === null) {
    return null;
  }
  const until = nextStartOnPath(projection, session.started, session.id, worktree);
  const activity = readActivity(harness, claudeConfigDirFor(session.started, env), {
    worktree,
    from: new Date(session.started.ts),
    until,
    route: session.route,
    sessionIds: ownSessionIds(projection, session, env),
  }, env);

  const subject =
    session.family === 'retro'
      ? { type: 'retro.observed' as const, retro: session.id }
      : session.family === 'walkthrough'
        ? { type: 'walkthrough.observed' as const, walkthrough: session.id }
        : { type: 'session.observed' as const, session: session.id };
  const snapshot: AnySessionObserved = {
    ...subject,
    collector: { version: COLLECTOR_VERSION, sources: [HARNESS_SOURCE[harness]] },
    transcripts: copyTranscripts(store, activity.files),
    startedAt: activity.startedAt,
    lastActivityAt: activity.lastActivityAt,
    humanTurns: activity.humanTurns,
    commandTurns: activity.commandTurns,
    followUpTurns: activity.followUpTurns,
    tokens: activity.tokens,
    notionalCostUSD: activity.notionalCostUSD,
    quota: spendsClaudeQuota(harness) ? quotaFor(store, session.started, activity, until) : null,
  };
  const unchanged = session.observed !== null && isDeepStrictEqual(withoutEnvelope(session.observed), snapshot);
  if (!unchanged) {
    store.append(snapshot);
  }
  return { snapshot, written: !unchanged };
}

/**
 * Writes a whole `attempt.observed` snapshot, copying the transcripts into `blobs/`. Nothing
 * is written when the snapshot matches the newest one already in the log.
 */
function collectAttempt(
  store: EventStore,
  projection: Projection,
  attempt: ProjectedAttempt,
  env: NodeJS.ProcessEnv,
  collect: CollectOptions,
): { snapshot: ObservedEvent; written: boolean } | null {
  const harness = attempt.route?.harness;
  if (harness !== 'claude-code' && harness !== 'dsh-tui') {
    return null;
  }
  const worktree = attempt.started['worktree'];
  const nextStart = typeof worktree === 'string' ? nextStartOnPath(projection, attempt.started, attempt.id, worktree) : null;
  const activity =
    typeof worktree === 'string'
      ? readActivity(harness, claudeConfigDirFor(attempt.started, env), {
          worktree,
          from: new Date(attempt.started.ts),
          until: nextStart,
          route: attempt.route,
        }, env)
      : null;
  const files = activity?.files ?? [];
  const path = typeof worktree === 'string' ? worktree : null;
  const branch = typeof attempt.started['branch'] === 'string' ? attempt.started['branch'] : null;
  const lookup = findPr({
    repo: attempt.repo,
    branch,
    files,
    cwd: path ?? process.cwd(),
    env,
    mode: collect.mode,
    known: knownPr(attempt),
    hint: collect.hint ?? null,
    batch: collect.prs,
  });
  const listed = listCommits(lookup, () => localCommitsFor(attempt, path, env));
  const all = listed ?? NONE_LISTED;
  const takeover = commitsEndOf(projection, attempt);
  let own: OwnCommits;
  if (takeover === null) {
    own = { commits: all.commits, unplaced: false };
  } else if (path !== null && takeover.head !== null) {
    // The Attempt's commits stop where its Review, or a later Attempt in its worktree, started.
    const split = splitAtHead(all, { cwd: path, env, head: takeover.head });
    own = { commits: split.before, unplaced: split.unknown };
  } else {
    // Without that start there is no telling which commits are the Attempt's.
    own = { commits: all.commits, unplaced: true };
  }
  const commits = observeCommits(listed, own, attempt.certainSplit, files, handoffOf(attempt.started));

  const snapshot: ObservedEvent = {
    type: 'attempt.observed',
    attempt: attempt.id,
    collector: { version: COLLECTOR_VERSION, sources: [HARNESS_SOURCE[harness], 'git', 'github'] },
    transcripts: copyTranscripts(store, files),
    startedAt: activity?.startedAt ?? null,
    lastActivityAt: activity?.lastActivityAt ?? null,
    humanTurns: activity?.humanTurns ?? 0,
    commandTurns: activity?.commandTurns ?? 0,
    followUpTurns: activity?.followUpTurns ?? 0,
    commits,
    pr: lookup?.pr ?? null,
    tokens: activity?.tokens ?? [],
    notionalCostUSD: activity?.notionalCostUSD ?? 0,
    routeDrift: activity?.routeDrift ?? [],
    quota: spendsClaudeQuota(harness) ? quotaFor(store, attempt.started, activity, nextStart) : null,
  };

  const unchanged = attempt.observed !== null && isDeepStrictEqual(withoutEnvelope(attempt.observed), snapshot);
  if (!unchanged) {
    store.append(snapshot);
  }
  return { snapshot, written: !unchanged };
}

/** The Claude quota over an Attempt's, a Review's or a session's window, read from the status line's samples. */
function quotaFor(
  store: EventStore,
  started: StoredEvent,
  activity: HarnessActivity | null,
  until: Date | null,
): ObservedQuota {
  return observeQuota(readSamples(store), {
    from: new Date(started.ts),
    lastActivityAt: activity?.lastActivityAt == null ? null : new Date(activity.lastActivityAt),
    until,
    // Subagents share their parent's session ID.
    ownSessions: (activity?.files ?? []).filter((file) => !file.subagent).map((file) => claudeSessionId(file.path)),
    transcriptHits: activity?.rateLimitHits ?? [],
  });
}

/**
 * Writes a whole `review.observed` snapshot, over the Review's own window: from its start until
 * the next Attempt or Review in that worktree. Nothing is written when it matches the newest one.
 */
function collectReview(
  store: EventStore,
  projection: Projection,
  review: ProjectedReview,
  env: NodeJS.ProcessEnv,
  collect: CollectOptions = SWEEP,
): { snapshot: ReviewObservedEvent; written: boolean; files: TranscriptFile[] } | null {
  const harness = review.route.harness;
  const worktree = review.started['worktree'];
  if ((harness !== 'claude-code' && harness !== 'dsh-tui') || typeof worktree !== 'string') {
    return null;
  }
  const until = nextStartOnPath(projection, review.started, review.id, worktree);
  const activity = readActivity(harness, claudeConfigDirFor(review.started, env), {
    worktree,
    from: new Date(review.started.ts),
    until,
    route: review.route,
  }, env);
  const head = reviewHeadOf(review);
  const branch = typeof review.started['branch'] === 'string' ? review.started['branch'] : null;
  const ticket = (review.started['ticket'] ?? {}) as { repo?: unknown };
  const repo = typeof ticket.repo === 'string' ? ticket.repo : null;

  // Without the Review's start there is no telling which commits are its own.
  let commits: ObservedCommits = { harness: [], hand: [], uncertain: true };
  if (head !== null) {
    // The watcher leaves GitHub to the Attempt's own collection: the commits come from the worktree.
    const lookup =
      collect.mode === 'watch'
        ? null
        : findPr({
            repo,
            branch,
            files: activity.files,
            cwd: worktree,
            env,
            known: reviewKnownPr(projection, review),
            batch: collect.prs,
          });
    const listed = listCommits(lookup, () => localCommits({ cwd: worktree, env, baseSha: head, branch: branch ?? 'HEAD' }));
    const all = listed ?? NONE_LISTED;
    const at = { cwd: worktree, env };
    // A later Attempt in this worktree builds on the Review's commits, so they stop at its start.
    const nextHead = baseShaOf(nextReusedAttempt(projection, review.started));
    const beforeNext = nextHead === null ? null : splitAtHead(all, { ...at, head: nextHead });
    // Only what came after the Review started is the Review's, however the list was found.
    const split = splitAtHead(beforeNext === null ? all : { ...all, commits: beforeNext.before }, { ...at, head });
    const own = { commits: split.after, unplaced: split.unknown || beforeNext?.unknown === true };
    commits = observeCommits(listed, own, review.certainSplit, activity.files);
  }

  const snapshot: ReviewObservedEvent = {
    type: 'review.observed',
    review: review.id,
    collector: { version: COLLECTOR_VERSION, sources: [HARNESS_SOURCE[harness], 'git', 'github'] },
    transcripts: copyTranscripts(store, activity.files),
    startedAt: activity.startedAt,
    lastActivityAt: activity.lastActivityAt,
    humanTurns: activity.humanTurns,
    commandTurns: activity.commandTurns,
    followUpTurns: activity.followUpTurns,
    commits,
    tokens: activity.tokens,
    notionalCostUSD: activity.notionalCostUSD,
    routeDrift: activity.routeDrift,
    reviewResult: activity.reviewResult,
    quota: spendsClaudeQuota(harness) ? quotaFor(store, review.started, activity, until) : null,
  };
  const unchanged = review.observed !== null && isDeepStrictEqual(withoutEnvelope(review.observed), snapshot);
  if (!unchanged) {
    store.append(snapshot);
  }
  return { snapshot, written: !unchanged, files: activity.files };
}

const NONE_LISTED: ListedCommits = { commits: [], oldestFirst: false };

/** Null when neither the PR nor the worktree can list them. */
function listCommits(lookup: PrLookup | null, local: () => Commit[] | null): ListedCommits | null {
  if (lookup?.commits != null) {
    return { commits: lookup.commits, oldestFirst: true };
  }
  const commits = local();
  return commits === null ? null : { commits, oldestFirst: false };
}

/** The commits taken as one Attempt's or Review's own. */
interface OwnCommits {
  commits: readonly Commit[];
  /** A commit couldn't be put on either side of a boundary, so which are its own is a guess. */
  unplaced: boolean;
}

/**
 * Splits an Attempt's or Review's own commits into Harness and Hand commits. When they can't be
 * listed or placed, as once the worktree is gone, a certain split is never replaced by a worse one:
 * the last certain split's commits are used again.
 */
function observeCommits(
  listed: ListedCommits | null,
  own: OwnCommits,
  certainSplit: CertainSplit | null,
  files: readonly TranscriptFile[],
  handoff: readonly HandoffCommit[] = [],
): ObservedCommits {
  const calls = readGitCalls(files);
  if (certainSplit !== null && (listed === null || own.unplaced)) {
    return reclassifyCommits(certainSplit.commits, listed?.commits ?? [], calls, handoff);
  }
  const classified = classifyCommits(own.commits, calls, handoff);
  return { ...classified, uncertain: classified.uncertain || own.unplaced };
}

/** The next Attempt to start in the same worktree by reusing it, or null. */
function nextReusedAttempt(projection: Projection, started: StoredEvent): StoredEvent | null {
  const later = laterStartsOnPath(projection, started, started['worktree']).filter(
    (other) => other.started.type === 'attempt.started' && Array.isArray(other.started['handoff']),
  );
  return later[0]?.started ?? null;
}

/**
 * Where an Attempt's commits stop: the HEAD its Review or the next Attempt in its worktree
 * started on, whichever came first. Null when neither has started; a null `head` when the
 * Review's wasn't recorded.
 */
function commitsEndOf(projection: Projection, attempt: ProjectedAttempt): { head: string | null } | null {
  const { review } = attempt;
  const next = nextReusedAttempt(projection, attempt.started);
  if (review !== null && (next === null || review.started.ts <= next.ts)) {
    return { head: reviewHeadOf(review) };
  }
  return next === null ? null : { head: baseShaOf(next) };
}

/** The base commit an `attempt.started` records, or null. */
function baseShaOf(started: StoredEvent | null): string | null {
  const base = started?.['base'];
  return typeof base === 'object' && base !== null && typeof (base as { sha?: unknown }).sha === 'string'
    ? (base as { sha: string }).sha
    : null;
}

/** What an Attempt in a reused worktree was handed; empty for one that got a new worktree. */
function handoffOf(started: StoredEvent): HandoffCommit[] {
  const handoff = started['handoff'];
  return Array.isArray(handoff) ? (handoff as HandoffCommit[]) : [];
}

/** The branch's HEAD as the Review started, or null when the wrapper couldn't read it. */
function reviewHeadOf(review: ProjectedReview | null): string | null {
  const head = review?.started['head'];
  return typeof head === 'string' && head !== '' ? head : null;
}

/** Copies each transcript into the blob store, so the snapshot outlives the Harness's own logs. */
function copyTranscripts(store: EventStore, files: readonly TranscriptFile[]): ObservedEvent['transcripts'] {
  return files.map((file) => {
    const sha256 = store.putBlob(file.content);
    return { path: file.path, sha256, copiedTo: `blobs/${sha256}.zst`, subagent: file.subagent };
  });
}

/** The Claude session ID the wrapper pinned at launch; null for dsh, which picks its own. */
export function pinnedSessionId(started: StoredEvent): string | null {
  const launch = (started['launch'] ?? {}) as { sessionId?: unknown };
  return typeof launch.sessionId === 'string' && launch.sessionId !== '' ? launch.sessionId : null;
}

/**
 * The pinned Claude session and, once a Resume has reopened the record, every conversation carried
 * on from it or from one reopened; null for dsh, whose first session ID isn't known.
 */
function ownSessionIds(projection: Projection, session: AnyRecordedSession, env: NodeJS.ProcessEnv): string[] | null {
  const pinned = pinnedSessionId(session.started);
  if (pinned === null) return null;
  if (session.resumes.length === 0) return [pinned];
  return [...withSuccessors([pinned, ...resumedConversations(session.resumes)], conversationsOf(projection, session, env))];
}

/** The conversation each of a record's Resumes reopened. */
export function resumedConversations(resumes: readonly StoredEvent[]): string[] {
  return resumes.flatMap((resume) => (typeof resume['conversation'] === 'string' ? [resume['conversation']] : []));
}

/** Reads a Harness's logs; each Harness decides where its home is. */
function readActivity(
  harness: Harness,
  claudeConfigDir: string,
  window: Omit<ActivityWindow, 'home'>,
  env: NodeJS.ProcessEnv,
): HarnessActivity {
  switch (harness) {
    case 'claude-code':
      return readClaudeActivity({ ...window, home: claudeConfigDir });
    case 'dsh-tui':
      return readDshActivity({ ...window, home: dshHome(env) });
  }
}

/**
 * Where a Claude Attempt's or Review's transcripts landed: the config dir recorded at launch,
 * since a profile can move it away from the environment's default.
 */
export function claudeConfigDirFor(started: StoredEvent, env: NodeJS.ProcessEnv): string {
  const launch = (started['launch'] ?? {}) as { claudeConfigDir?: unknown };
  return typeof launch.claudeConfigDir === 'string' ? launch.claudeConfigDir : claudeConfigDir(env);
}

/**
 * The next Attempt, Review, Planning or Retro session that started in the same worktree path ends this
 * one's window. An Attempt's own Review counts, so the Attempt's window stops where its Review begins.
 */
function nextStartOnPath(projection: Projection, started: StoredEvent, selfId: string, worktree: string): Date | null {
  const later = laterStartsOnPath(projection, started, worktree).filter((other) => other.id !== selfId);
  return later[0] === undefined ? null : new Date(later[0].started.ts);
}

/** Every Attempt, Review, Planning and Retro session to start in `worktree` after `started`, oldest first. */
export function laterStartsOnPath(
  projection: Projection,
  started: StoredEvent,
  worktree: unknown,
): Array<{ id: string; started: StoredEvent }> {
  return [
    ...projection.attempts.map((other) => ({ id: other.id, started: other.started })),
    ...projection.reviews.map((other) => ({ id: other.id, started: other.started })),
    ...projection.recordedSessions.map((other) => ({ id: other.id, started: other.started })),
  ]
    .filter((other) => other.started['worktree'] === worktree && other.started.ts > started.ts)
    .sort((left, right) => left.started.ts.localeCompare(right.started.ts));
}

/** The PR the Attempt's newest snapshot carries, or null when it has none. */
function knownPr(attempt: ProjectedAttempt): PrSnapshot | null {
  const pr = attempt.observed?.['pr'];
  return typeof pr === 'object' && pr !== null && typeof (pr as { number?: unknown }).number === 'number'
    ? (pr as PrSnapshot)
    : null;
}

/** A Review's PR is its Attempt's. */
function reviewKnownPr(projection: Projection, review: ProjectedReview): PrSnapshot | null {
  const attempt = projection.attempts.find((candidate) => candidate.id === review.attempt);
  return attempt === undefined ? null : knownPr(attempt);
}

/**
 * Reads, before the sweep builds any snapshot, every PR it will ask about: the number the
 * snapshot carries or the transcript's `pr-link` shows (a Review's too), one query per repo.
 * An Attempt with neither is left to the branch lookup. The transcripts are read only for an
 * Attempt whose snapshot doesn't have the number yet.
 */
function prefetchPrs(
  batch: PrBatch,
  projection: Projection,
  attempts: readonly ProjectedAttempt[],
  env: NodeJS.ProcessEnv,
): void {
  const wanted = new Map<string, Set<number>>();
  const want = (repo: string | null, number: number): void => {
    if (repo === null) return;
    wanted.set(repo, (wanted.get(repo) ?? new Set<number>()).add(number));
  };
  for (const attempt of attempts) {
    const known = knownPr(attempt)?.number ?? null;
    if (known !== null) {
      want(attempt.repo, known);
      continue;
    }
    const sources = [
      { id: attempt.id, started: attempt.started, route: attempt.route },
      ...(attempt.review === null ? [] : [{ id: attempt.review.id, started: attempt.review.started, route: attempt.review.route }]),
    ];
    for (const source of sources) {
      try {
        const link = readPrLink(windowActivity(projection, source.id, source.started, source.route, env)?.files ?? []);
        if (link !== null) {
          want(link.repository ?? attempt.repo, link.number);
        }
      } catch {
        // Unreadable transcripts are the collection's own failure to report.
      }
    }
  }
  for (const [repo, numbers] of wanted) {
    batch.ensure(repo, [...numbers]);
  }
}

function lastActivity(attempt: ProjectedAttempt): string {
  const observed = attempt.observed?.['lastActivityAt'];
  return typeof observed === 'string' ? observed : attempt.started.ts;
}

/**
 * The Attempt's commits from its branch against the recorded base. Used when there is no PR,
 * or when GitHub didn't return the PR's commit list. Null when they can't be listed.
 */
function localCommitsFor(
  attempt: ProjectedAttempt,
  worktree: string | null,
  env: NodeJS.ProcessEnv,
): Commit[] | null {
  const baseSha = baseShaOf(attempt.started);
  if (baseSha === null || worktree === null) {
    return null;
  }
  const branch = typeof attempt.started['branch'] === 'string' ? attempt.started['branch'] : 'HEAD';
  return localCommits({ cwd: worktree, env, baseSha, branch });
}

function withoutEnvelope(event: StoredEvent): Record<string, unknown> {
  const { v: _v, id: _id, ts: _ts, ...rest } = event;
  return rest;
}

/** `cph collect [--all]`. */
export function runCollect(args: string[], context: CommandContext): number {
  const { values } = parseArgs({ args, strict: true, options: { all: { type: 'boolean' }, 'in-flight': { type: 'boolean' } } });
  const store = new EventStore({ env: context.env });
  if (values['in-flight'] === true) {
    const watched = collectInFlight(store, context.env, (line) => context.stderr.write(`${line}\n`));
    const count = watched.collected.length;
    context.stdout.write(`${count} new snapshot${count === 1 ? '' : 's'}\n`);
    return 0;
  }
  const result = sweep(store, context.env, { all: values.all === true });

  const count = result.collected.length;
  context.stdout.write(`${count} new snapshot${count === 1 ? '' : 's'}\n`);
  if (result.stale.length > 0) {
    context.stdout.write('Not ended and quiet for 3 days; record how they ended:\n');
    for (const item of result.stale) {
      context.stdout.write(
        `  ${item.attempt}  ${item.ticket}  last activity ${item.lastActivityAt.slice(0, 10)}\n    cph mark ${item.attempt} --reason <done|escalated|abandoned>\n`,
      );
    }
  }
  return 0;
}
