import { existsSync } from 'node:fs';

import { finishedWork, sweep } from './collector.js';
import { configFromEnv, routeChoice, type Config, type RouteChoice } from './config.js';
import { addCost, emptyCost, type Cost } from './cost.js';
import { messageOf, NotFound } from './errors.js';
import {
  blockersOf,
  classifyIssues,
  isReadyForBuild,
  ticketBuild,
  type ClassifiedIssue,
  type ContainerKind,
  type Issue,
  type IssueSummary,
  type TicketBuild,
} from './issues.js';
import { GithubCache } from './github-cache.js';
import { attemptRow, type AttemptRow } from './in-flight.js';
import { record, stringOrNull } from './json.js';
import type { PlanningKind } from './pending.js';
import { judgePr, prKey, prRef, type PrReadiness, type PrRef, type PrWork } from './pr-readiness.js';
import {
  awaitsGrading,
  breakdownTotal,
  openDisagreement,
  openRetroCandidate,
  prState,
  project,
  projectWithQuota,
  reviewBlocker,
  rowName,
  type CostBreakdown,
  type Grade,
  type OpenDisagreement,
  type OpenRetroCandidate,
  type ProjectedAttempt,
  type ProjectedReview,
  type ProjectedWorktree,
  type Projection,
} from './projection.js';
import { PrBatch } from './prs.js';
import { ResumeStates, type ResumeState } from './resume.js';
import { EventStore, type StoredEvent } from './store.js';
import { bySubIssueOrder } from './sub-issue-order.js';
import type { ReviewResult } from './transcripts.js';
import { attemptInFlightIn, cleanUpFinishedWorktrees, cleanUpWalkthroughWorktrees, cleanupAttempt } from './worktree-cleanup.js';

/** A merged Ticket stays on the board this long after its PR merged. */
const MERGED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** The Ticket stages in workflow order, which is the order the board lists them. */
const TICKET_STAGES = ['planning', 'ready', 'implementing', 'in-review', 'pr-open', 'merged'] as const;

/** One position a Ticket has reached on the Project board. */
export type TicketStage = (typeof TICKET_STAGES)[number];

/** One Attempt on a Ticket's way to where it is. */
export interface BoardStep {
  attempt: string;
  /** Its Tier, or its Route when it ran Off-Ladder. */
  rowName: string;
  grade: Grade | null;
  endReason: ProjectedAttempt['endReason'];
  open: boolean;
  /** Ended with no end reason. */
  needsMark: boolean;
}

/** The Review in flight over a Ticket's Attempts, else where its newest Attempt stands on one. */
export interface BoardReview {
  /** The Review that has started, or null when none has. */
  id: string | null;
  /** The Attempt this is about. */
  attempt: string;
  open: boolean;
  tier: string | null;
  route: RouteChoice | null;
  /** Whether a Review can start now, and why not when it can't. */
  available: boolean;
  reason: string | null;
  /** Where the Review stands on being resumed; null when none has started. */
  resume: ResumeState['resume'] | null;
  /** In flight, but its Harness is gone. */
  interrupted: boolean;
}

/** The newest Attempt's PR, as last collected. */
export interface BoardPr {
  state: string | null;
  number: number | null;
  url: string | null;
  mergedAt: string | null;
}

/** The one PR a card links: the newest Attempt's PR, else the newest Linked PR. */
export type BoardPrLink = Pick<BoardPr, 'number' | 'url'>;

/** Looked at over all a Ticket's Attempts. They decorate a card and never move it. */
export interface NeedsYouFlags {
  unmarked: boolean;
  graderDisagreement: boolean;
  retroCandidate: boolean;
}

/** Why a Ticket with Attempts is back before Build. */
export type LastOutcome = 'escalated' | 'abandoned' | 'pr-closed';

export interface BoardTicket extends TicketBuild {
  key: string;
  repo: string;
  issue: number;
  title: string;
  url: string;
  labels: string[];
  stage: TicketStage;
  /** Every Attempt, in the order they started. */
  path: BoardStep[];
  review: BoardReview | null;
  pr: BoardPr | null;
  /** The PR the card links, from an Attempt or a Linked PR. Display only: no Ticket stage reads it. */
  prLink: BoardPrLink | null;
  /** Whether that PR can be merged now, and why not; null when the card has no open PR to judge. */
  prReadiness: PrReadiness | null;
  needsYou: NeedsYouFlags;
  /** The open Planning session's kind, or null when none is open. */
  session: PlanningKind | null;
  lastOutcome: LastOutcome | null;
  /** Since when it has been in its stage, where the event log says. */
  enteredAt: string | null;
  /** How long the Attempt or Review in flight has run. */
  elapsedMs: number | null;
  /** The Attempt or Review in flight is Finished: its Harness said its work is complete. Not a Needs-you flag. */
  finished: boolean;
  /**
   * The Attempt the card's actions are about: the one in flight, else the one under Review, else
   * the newest.
   */
  attempt: AttemptRow | null;
  /** Why a Refresh left the Ticket's finished worktree in place; null unless it did. Not a Needs-you flag. */
  worktreeKept: string | null;
  /**
   * Whether the page offers Remove anyway for the kept worktree: false while an Attempt is in
   * flight in it, which only its Ticket can end, and when none was kept.
   */
  worktreeRemovable: boolean;
  /** When the Ticket's finished worktree was removed; null while it is still there. */
  worktreeRemovedAt: string | null;
}

/** A Ticket as the board lists it: its card, plus the group it shows in. */
export interface BoardCard extends BoardTicket {
  /** The shown map or spec it sits directly under, whose group it shows in; null for Other Tickets. */
  container: number | null;
  /** Labelled `wayfinder:*` with no shown map to sit under: a card, but no stage the rail counts. */
  wayfinder: boolean;
}

/** A map, spec or Wayfinder ticket as the board shows it: its issue and its open Planning session. */
export interface BoardIssue extends IssueSummary {
  session: PlanningKind | null;
}

/** One open Wayfinder ticket under a map or spec: a slim row, never a Ticket card. */
export interface BoardChild extends BoardIssue {
  blockers: TicketBuild['blockers'];
}

/** A Wayfinder map or spec: a group's header and its Wayfinder tickets. Its Tickets name it from their cards. */
export interface BoardContainer extends BoardIssue {
  kind: ContainerKind;
  /** How many of its sub-issues are closed. */
  closed: number;
  /** Its sub-issues' numbers in GitHub's sub-issue order, which its children are listed in; empty when they couldn't be read. */
  subIssues: number[];
  /** In sub-issue order; any not in `subIssues` last, by number. */
  children: BoardChild[];
}

export interface Board {
  repo: string;
  /** The newest observation of the Project's work, or null before anything was collected. */
  asOf: string | null;
  /** In stage order, each stage in its own order. Each Ticket is here once, and so is each Wayfinder ticket with no shown map (`wayfinder`). */
  tickets: BoardCard[];
  /** Newest issue first. */
  containers: BoardContainer[];
  /** Worktrees a Refresh kept for issues now closed, which have no card to show it on; by issue. */
  keptWorktrees: BoardKeptWorktree[];
}

/** A closed issue's worktree a Refresh kept: a short row with its reason and Remove anyway. */
export interface BoardKeptWorktree {
  issue: number;
  title: string;
  url: string;
  reason: string;
  /** As `BoardTicket['worktreeRemovable']`: false while an Attempt is in flight in it. */
  removable: boolean;
}

/** One Review over an Attempt, as the Ticket detail page shows it. */
export interface TicketReview extends ResumeState {
  id: string;
  attempt: string;
  /** The Tier the Review ran on, which is always one of the Ladder's. */
  tier: string | null;
  route: RouteChoice;
  open: boolean;
  startedAt: string;
  endedAt: string | null;
  /** From the Review's start to its end, or to now while it is in flight. */
  elapsedMs: number;
  /** The Review's own Grade, never blended into the Attempt's. */
  grade: Grade | null;
  /** What the Review cost. */
  cost: Cost;
  /** What the Review found, or null when its transcript gave no result. */
  result: ReviewResult | null;
  /** In flight, and its Harness has said its work is complete. */
  finished: boolean;
}

/** What one Ticket took, over every Planning session, Attempt and Review about it. */
export interface TicketCost extends CostBreakdown {
  /** The sum of the three parts. The grader is never one. */
  total: Cost;
}

/** One Planning session about a Ticket, with what it cost. */
export interface TicketPlanningSession {
  id: string;
  kind: PlanningKind | null;
  startedAt: string;
  endedAt: string | null;
  cost: Cost;
}

/** One Attempt in a Ticket's history: its row, plus the Grade and Review it got. */
export interface TicketAttempt extends AttemptRow {
  /** Grade v1, or null while it can't be judged. */
  grade: Grade | null;
  /** From its start to its end, or to now while it is in flight. */
  elapsedMs: number;
  /** The PR this Attempt's newest snapshot saw, or null when it saw none. */
  pr: BoardPr | null;
  /** What the Attempt cost. */
  cost: Cost;
  /** The Review over this Attempt, when one has started. */
  reviewRun: TicketReview | null;
  /** The Grader disagreement still waiting for my Grade ruling, or null. */
  disagreement: OpenDisagreement | null;
  /** Why it is a Retro candidate still waiting for a Retro session or a Skip, or null. */
  retroCandidate: OpenRetroCandidate | null;
  /** `cph grade` would give it a Grader verdict now. */
  awaitsGrading: boolean;
}

/**
 * One Ticket's whole history, whether or not the board lists it. An older merged Ticket is off
 * the board and has no stage, but its Attempts, Reviews and PR are still all here.
 */
export interface TicketDetail extends Omit<BoardTicket, 'stage'> {
  /** Its Ticket stage, or null when the board would not give it one. */
  stage: TicketStage | null;
  /** Whether the board shows the Ticket: as its own card, or as a Wayfinder ticket under a map or spec. */
  onBoard: boolean;
  /** For a Wayfinder ticket, the map the board lists it under, which a Grill on it names; else null. */
  map: number | null;
  /** What the Ticket took, part by part, and in total. */
  cost: TicketCost;
  /** Every Planning session about the Ticket, with what it cost. */
  planning: TicketPlanningSession[];
  /** Every Attempt, in the order they started, with its Grade and Review. */
  attempts: TicketAttempt[];
}

/** What a Ticket's card fields are read against, beyond its issue and history. */
interface TicketContext {
  config: Config;
  events: readonly StoredEvent[];
  /** The Project's recorded worktrees, for a Ticket whose worktree no merged Attempt cleans up. */
  worktrees: readonly ProjectedWorktree[];
  /** What is running in a worktree is read from it. */
  projection: Projection;
  session: PlanningKind | null;
  /** The ids of the Finished Attempts and Reviews. */
  finished: ReadonlySet<string>;
  resumes: ResumeStates;
  now: number;
}

/** Where a Ticket stands, as the stage ladder reads it. */
interface Placement {
  stage: TicketStage;
  lastOutcome: LastOutcome | null;
  enteredAt: string | null;
}

/** The page's Refresh: collects only this Project's work, removes its finished worktrees (its Walkthroughs' too), then reads its board. */
export function refreshBoard(repo: string, env: NodeJS.ProcessEnv, cwd: string, cache = new GithubCache()): Board {
  // A Refresh always asks GitHub again.
  cache.expireRepo(repo);
  const store = new EventStore({ env });
  // The sweep and the cleanup read the Project's PRs together.
  const prs = new PrBatch(env, cwd);
  sweep(store, env, { repo, prs });
  try {
    cleanUpFinishedWorktrees(store, repo, env, cwd, prs);
  } catch (error) {
    // Orca or git couldn't be asked: the board still answers, and the next Refresh tries again.
    process.stderr.write(`cph: worktree cleanup for ${repo} failed: ${messageOf(error)}\n`);
  }
  try {
    // The Project's Walkthrough worktrees whose Outside PR merged or closed go too.
    cleanUpWalkthroughWorktrees(store, repo, env, cwd, prs);
  } catch (error) {
    process.stderr.write(`cph: Walkthrough worktree cleanup for ${repo} failed: ${messageOf(error)}\n`);
  }
  // The cleanup moves cph out of a worktree it removes from under it.
  return readBoard(repo, env, existsSync(cwd) ? cwd : process.cwd(), Date.now(), cache);
}

/** What reading a Project's work gathers, before the board's page payload is cut from it. */
interface BoardState {
  config: Config;
  events: readonly StoredEvent[];
  projection: Projection;
  histories: Map<number, ProjectedAttempt[]>;
  sessions: Map<number, PlanningKind>;
  /** The ids of the Project's Finished Attempts and Reviews. */
  finished: ReadonlySet<string>;
  /** What can be resumed, against the processes running as the board was read. */
  resumes: ResumeStates;
  /** The open issues, and the closed ones that may still be shown. */
  issues: ClassifiedIssue[];
  tickets: Unjudged<BoardCard>[];
  containers: BoardContainer[];
  keptWorktrees: BoardKeptWorktree[];
  asOf: string | null;
}

/** One Project's board, read from `gh` and the store as they are: nothing is collected. */
export function readBoard(
  repo: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  now = Date.now(),
  cache = new GithubCache(),
): Board {
  const state = readBoardState(repo, env, cwd, now, { cache });
  return {
    repo,
    asOf: state.asOf,
    tickets: withPrReadiness(repo, state.tickets, state, env, cwd, cache),
    containers: state.containers,
    keptWorktrees: state.keptWorktrees,
  };
}

/**
 * One Ticket with its whole history, whether or not the board lists it: an older merged Ticket
 * is off the board and has no stage, but its Attempts, Reviews and PR are still here.
 */
export function readTicket(
  repo: string,
  issue: number,
  env: NodeJS.ProcessEnv,
  cwd: string,
  now = Date.now(),
  cache = new GithubCache(),
): TicketDetail {
  // A Ticket read names its parent but never groups a container's children, so it skips the order read.
  const state = readBoardState(repo, env, cwd, now, { subIssueOrder: false, cache });
  const history = historyOf(state.histories, issue);
  const entry = ticketEntry(state, repo, issue, history, env, cwd, cache);
  if (entry === null) {
    throw new NotFound(`no Ticket #${issue} in ${repo}`);
  }
  // A map or spec holds Tickets but is never one itself.
  if (entry.container !== null) {
    throw new NotFound(`#${issue} in ${repo} is a ${entry.container}, not a Ticket`);
  }
  const onCard = state.tickets.some((ticket) => ticket.issue === issue);
  // Only a Wayfinder ticket is a container's child, so only one names a map.
  const parent = state.containers.find((shown) => shown.children.some((child) => child.number === issue)) ?? null;
  const placement = placementOf(entry, history, now);
  // A Planning-only Ticket has no Attempt yet, so its sessions are found by issue, not by the
  // projection's Ticket. A Wayfinder ticket's Grill is Map cost, not Ticket cost.
  const planning = entry.wayfinder
    ? []
    : state.projection.sessions
        .filter((session) => session.repo === repo && session.issue === issue && session.kind !== 'wayfinder')
        .map((session) => ({
          id: session.id,
          kind: session.kind,
          startedAt: session.started.ts,
          endedAt: session.ended?.ts ?? null,
          cost: session.cost,
        }));
  const parts: CostBreakdown = {
    planning: planning.reduce((sum, session) => addCost(sum, session.cost), emptyCost()),
    attempts: history.reduce((sum, attempt) => addCost(sum, attempt.cost), emptyCost()),
    reviews: history.reduce(
      (sum, attempt) => (attempt.review === null ? sum : addCost(sum, attempt.review.cost)),
      emptyCost(),
    ),
  };
  const fields = ticketFields(repo, entry.issue, history, placement?.stage ?? null, placement, {
    config: state.config,
    events: state.events,
    worktrees: state.projection.worktrees.filter((worktree) => worktree.repo === repo),
    projection: state.projection,
    session: state.sessions.get(issue) ?? null,
    finished: state.finished,
    resumes: state.resumes,
    now,
  });
  return {
    ...withPrReadiness(repo, [fields], state, env, cwd, cache)[0]!,
    onBoard: onCard || parent !== null,
    map: parent?.kind === 'map' ? parent.number : null,
    cost: { ...parts, total: breakdownTotal(parts) },
    planning,
    attempts: ticketAttempts(history, state, now),
  };
}

function readBoardState(
  repo: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  now: number,
  options: { subIssueOrder?: boolean; cache?: GithubCache } = {},
): BoardState {
  const config = configFromEnv(env);
  const cache = options.cache ?? new GithubCache();
  const open = cache.openIssues(repo, env, cwd);
  const store = new EventStore({ env });
  const events = store.readEvents();
  const projection = projectWithQuota(events, store);
  const histories = attemptsByIssue(repo, projection);
  const finished = finishedWork(projection, env, (attemptRepo) => attemptRepo === repo);
  const resumes = new ResumeStates(projection);

  // A merge usually closes its issue, so every closed one that may still be shown is asked for in
  // one batched lookup; what `gh` can't give falls back to the title the event log recorded.
  const listed = new Set(open.map((issue) => issue.number));
  const candidates = [...histories].filter(
    ([number, history]) => !listed.has(number) && showsWhenClosed(history, now),
  );
  // A kept worktree's closed issue rides along, for its row's title.
  const keptFor = keptWorktreeIssues(repo, projection).filter(
    ([number]) => !listed.has(number) && !candidates.some(([candidate]) => candidate === number),
  );
  const fetched = cache.issuesByNumber(repo, [...candidates, ...keptFor].map(([number]) => number), env, cwd);
  const closed = candidates.map(
    ([number, history]) => fetched.get(number) ?? recordedIssue(repo, number, history),
  );

  const sessions = openSessions(repo, projection);
  const issues = classifyIssues(open);
  const shown = (entry: ClassifiedIssue): boolean =>
    !entry.hidden || historyOf(histories, entry.issue.number).some((attempt) => attempt.open);
  const summary = ({ issue }: ClassifiedIssue): BoardIssue => ({
    number: issue.number,
    title: issue.title,
    url: issue.url,
    labels: issue.labels,
    session: sessions.get(issue.number) ?? null,
  });

  const shownContainers = issues.filter((entry) => entry.container !== null && shown(entry));
  const subIssueOrder =
    options.subIssueOrder === false
      ? new Map<number, number[]>()
      : cache.subIssueOrder(repo, shownContainers.map((entry) => entry.issue.number), env, cwd);
  const containers: BoardContainer[] = shownContainers
    .map((entry) => {
      const subIssues = subIssueOrder.get(entry.issue.number) ?? [];
      const order = bySubIssueOrder(subIssues);
      return {
        kind: entry.container!,
        ...summary(entry),
        closed: entry.issue.closedSubIssues,
        subIssues,
        children: issues
          // A Wayfinder ticket with open sub-issues of its own heads its own group instead.
          .filter((other) => other.wayfinder && other.container === null && other.issue.parent === entry.issue.number && shown(other))
          .sort((left, right) => order(left.issue.number, right.issue.number))
          .map((other) => ({ ...summary(other), blockers: blockersOf(other.issue) })),
      };
    })
    .sort((left, right) => right.number - left.number);
  const containerOf = new Map(containers.map((container) => [container.number, container]));
  const contained = new Set(containers.flatMap((container) => container.children.map((entry) => entry.number)));

  const projectWorktrees = projection.worktrees.filter((worktree) => worktree.repo === repo);
  const allIssues = [...issues, ...classifyIssues(closed)];
  const tickets = allIssues.flatMap((entry): Unjudged<BoardCard>[] => {
    const { issue } = entry;
    // A Wayfinder ticket is a row under its container; one with no container shown gets a card.
    if (entry.container !== null || !shown(entry) || contained.has(issue.number)) {
      return [];
    }
    const history = historyOf(histories, issue.number);
    const placement = placementOf(entry, history, now);
    if (placement === null) {
      return [];
    }
    const container = issue.parent !== null && containerOf.has(issue.parent) ? issue.parent : null;
    return [
      {
        ...boardTicket(repo, issue, history, placement, {
          config,
          events,
          worktrees: projectWorktrees,
          projection,
          session: sessions.get(issue.number) ?? null,
          finished,
          resumes,
          now,
        }),
        container,
        wayfinder: entry.wayfinder,
      },
    ];
  });

  const carded = new Set(tickets.map((ticket) => ticket.issue));
  const keptWorktrees = keptWorktreeIssues(repo, projection)
    .filter(([number]) => !listed.has(number) && !carded.has(number))
    .map(([number, { reason, path }]) => {
      const issue = fetched.get(number) ?? closed.find((entry) => entry.number === number);
      return {
        issue: number,
        title: issue?.title ?? '',
        url: issue?.url || `https://github.com/${repo}/issues/${number}`,
        reason,
        removable: !attemptInFlightIn(projection, path),
      };
    });

  return {
    config,
    events,
    projection,
    histories,
    sessions,
    finished,
    resumes,
    issues: allIssues,
    tickets: tickets.sort(boardOrder),
    containers,
    keptWorktrees,
    asOf: newestObservation(repo, projection),
  };
}

/** Why a Refresh kept a worktree, and where it is. */
interface KeptWorktree {
  reason: string;
  path: string;
}

/** Each issue a Refresh kept a worktree for and has not removed since, with the reason and its path, by issue. */
function keptWorktreeIssues(repo: string, projection: Projection): Array<[number, KeptWorktree]> {
  const kept = new Map<number, KeptWorktree>();
  for (const worktree of projection.worktrees) {
    if (worktree.repo !== repo || worktree.removed !== null || worktree.kept === null) continue;
    const issue = worktree.kept['issue'];
    const reason = stringOrNull(worktree.kept['reason']);
    if (typeof issue === 'number' && reason !== null) kept.set(issue, { reason, path: worktree.path });
  }
  return [...kept].sort(([left], [right]) => left - right);
}

/** The issue a detail read is about: the board's copy when it has one, else `gh`'s, else what the log recorded. */
function ticketEntry(
  state: BoardState,
  repo: string,
  issue: number,
  history: readonly ProjectedAttempt[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  cache: GithubCache,
): ClassifiedIssue | null {
  const known = state.issues.find((entry) => entry.issue.number === issue);
  if (known !== undefined) {
    return known;
  }
  const read = cache.issueByNumber(repo, issue, env, cwd) ?? (history.length > 0 ? recordedIssue(repo, issue, history) : null);
  return read === null ? null : (classifyIssues([read])[0] ?? null);
}

/** Where a Ticket stands on the stage ladder; Wayfinder work is Planning whatever happened to it. */
function placementOf(entry: ClassifiedIssue, history: readonly ProjectedAttempt[], now: number): Placement | null {
  const ladder = placeTicket(history, entry.issue.labels, now);
  return entry.wayfinder ? { lastOutcome: null, enteredAt: null, ...ladder, stage: 'planning' } : ladder;
}

/** One Ticket's shared card fields, with a nullable stage so an off-board Ticket can carry them too. */
function ticketFields(
  repo: string,
  issue: Issue,
  history: readonly ProjectedAttempt[],
  stage: TicketStage | null,
  placement: Pick<Placement, 'lastOutcome' | 'enteredAt'> | null,
  context: TicketContext,
): Unjudged<Omit<TicketDetail, 'onBoard' | 'map' | 'cost' | 'planning' | 'attempts'>> {
  const { lastOutcome = null, enteredAt = null } = placement ?? {};
  const inFlight = history.some((attempt) => attempt.open || attempt.review?.open === true);
  const subject = cardAttempt(history);
  const newest = history.at(-1);
  const cleanup = cleanupAttempt(history);
  return {
    key: `${repo}#${issue.number}`,
    repo,
    issue: issue.number,
    title: issue.title,
    url: issue.url,
    labels: issue.labels,
    stage,
    ...ticketBuild(issue, context.config),
    path: history.map((attempt) => ({
      attempt: attempt.id,
      rowName: rowName(attempt),
      grade: attempt.grade,
      endReason: attempt.endReason,
      open: attempt.open,
      needsMark: attempt.unmarked,
    })),
    review: boardReview(history, context.resumes),
    pr: boardPr(newest),
    prLink: prLinkOf(boardPr(newest), issue),
    needsYou: {
      unmarked: history.some((attempt) => attempt.unmarked),
      graderDisagreement: history.some((attempt) => openDisagreement(attempt) !== null),
      retroCandidate: history.some((attempt) => openRetroCandidate(attempt) !== null),
    },
    session: context.session,
    lastOutcome,
    enteredAt,
    elapsedMs:
      inFlight && stage !== 'planning' && enteredAt !== null ? context.now - Date.parse(enteredAt) : null,
    finished: history.some(
      (attempt) => context.finished.has(attempt.id) || (attempt.review !== null && context.finished.has(attempt.review.id)),
    ),
    attempt: subject === undefined ? null : attemptRow(subject, context.events, context.config, context.resumes, context.finished),
    ...worktreeOutcome(cleanup, context, issue.number),
  };
}

/**
 * Whether the Ticket's worktree was kept or removed: as its merged `cleanupAttempt` says, else as
 * the newest worktree recorded against it says, when a Refresh kept or removed that one for it.
 */
function worktreeOutcome(
  cleanup: ProjectedAttempt | undefined,
  { worktrees, projection }: Pick<TicketContext, 'worktrees' | 'projection'>,
  issue: number,
): Pick<BoardTicket, 'worktreeKept' | 'worktreeRemovable' | 'worktreeRemovedAt'> {
  const removable = (kept: string | null, path: string | null): boolean =>
    kept !== null && path !== null && !attemptInFlightIn(projection, path);
  if (cleanup !== undefined && (cleanup.worktreeKept !== null || cleanup.worktreeRemoved !== null)) {
    return {
      worktreeKept: cleanup.worktreeKept,
      worktreeRemovable: removable(cleanup.worktreeKept, cleanup.worktree),
      worktreeRemovedAt: cleanup.worktreeRemoved?.ts ?? null,
    };
  }
  const newest = worktrees
    .filter((worktree) => worktree.issues.includes(issue))
    .reduce<ProjectedWorktree | undefined>((found, worktree) => (found === undefined || worktree.recordedAt > found.recordedAt ? worktree : found), undefined);
  const kept = newest?.kept?.['issue'] === issue ? stringOrNull(newest.kept['reason']) : null;
  return {
    worktreeKept: kept,
    worktreeRemovable: removable(kept, newest?.path ?? null),
    worktreeRemovedAt: newest?.removed?.ts ?? null,
  };
}

/** Every Attempt on a Ticket, oldest first, with its Grade, how long it ran and its Review. */
function ticketAttempts(
  history: readonly ProjectedAttempt[],
  { events, config, finished, resumes }: Pick<BoardState, 'events' | 'config' | 'finished' | 'resumes'>,
  now: number,
): TicketAttempt[] {
  return history.map((attempt) => {
    return {
      ...attemptRow(attempt, events, config, resumes, finished),
      grade: attempt.grade,
      elapsedMs: elapsedBetween(attempt.started.ts, attempt.open ? null : endOf(attempt), now),
      pr: boardPr(attempt),
      cost: attempt.cost,
      reviewRun: attempt.review === null ? null : ticketReview(attempt.review, resumes.ofReview(attempt.review, attempt), finished, now),
      disagreement: openDisagreement(attempt),
      retroCandidate: openRetroCandidate(attempt),
      awaitsGrading: awaitsGrading(attempt),
    };
  });
}

/** The Review's own record: which Tier it ran on, how long it took and what it found. */
function ticketReview(review: ProjectedReview, resume: ResumeState, finished: ReadonlySet<string>, now: number): TicketReview {
  return {
    id: review.id,
    attempt: review.attempt,
    tier: review.tier,
    route: routeChoice(review.route),
    open: review.open,
    startedAt: review.started.ts,
    endedAt: review.ended?.ts ?? null,
    elapsedMs: elapsedBetween(review.started.ts, review.open ? null : (review.ended?.ts ?? review.started.ts), now),
    grade: review.grade,
    cost: review.cost,
    result: review.reviewResult,
    finished: finished.has(review.id),
    ...resume,
  };
}

/** From `startedAt` to `endedAt`, or to now while it has no end; never negative. */
function elapsedBetween(startedAt: string, endedAt: string | null, now: number): number {
  return Math.max(0, (endedAt === null ? now : Date.parse(endedAt)) - Date.parse(startedAt));
}

function boardTicket(
  repo: string,
  issue: Issue,
  history: readonly ProjectedAttempt[],
  { stage, lastOutcome, enteredAt }: Placement,
  context: TicketContext,
): Unjudged<BoardTicket> {
  return {
    ...ticketFields(repo, issue, history, stage, { lastOutcome, enteredAt }, context),
    stage,
  };
}

/**
 * The stage ladder, first match wins, read from the newest Attempt by start time once no Attempt
 * is in flight. A Review in flight comes next, and steps aside when the newest Attempt's PR is
 * open. Null for a Ticket whose merge is too old to be on the board.
 */
function placeTicket(history: readonly ProjectedAttempt[], labels: readonly string[], now: number): Placement | null {
  const labelStage = isReadyForBuild(labels) ? 'ready' : 'planning';
  const place = (stage: TicketStage, enteredAt: string | null, lastOutcome: LastOutcome | null = null): Placement => ({
    stage,
    lastOutcome,
    enteredAt,
  });

  const running = history.find((attempt) => attempt.open);
  if (running !== undefined) {
    return place('implementing', running.started.ts);
  }
  const newest = history.at(-1);
  if (newest === undefined) {
    return place(labelStage, null);
  }

  const pr = prState(newest);
  // A Review still running keeps the Ticket In review, unless the newest Attempt's PR is already open.
  const review = openReview(history)?.review;
  if (review != null && pr !== 'open') {
    return place('in-review', review.started.ts);
  }
  const endedAt = endOf(newest);
  if (newest.endReason === 'escalated' || newest.endReason === 'abandoned') {
    return place(labelStage, endedAt, newest.endReason);
  }
  if (newest.endReason === null) {
    // Mark comes before Review, but a merge is a merge.
    return pr === 'merged' && mergedWithinWindow(newest, now)
      ? place('merged', mergeTime(newest))
      : place('in-review', endedAt);
  }
  if (newest.reviewable) {
    return place('in-review', endedAt);
  }
  if (pr === 'merged') {
    return mergedWithinWindow(newest, now) ? place('merged', mergeTime(newest)) : null;
  }
  if (pr === 'closed') {
    return place(labelStage, endedAt, 'pr-closed');
  }
  const reviewedAt = newest.review?.ended?.ts ?? endedAt;
  // Reviewed, but GitHub reports no PR: it waits In review, never back in Ready.
  return place(pr === 'open' ? 'pr-open' : 'in-review', reviewedAt);
}

/** A closed issue is only shown while an Attempt is in flight, or for the window after its merge. */
function showsWhenClosed(history: readonly ProjectedAttempt[], now: number): boolean {
  if (history.some((attempt) => attempt.open)) {
    return true;
  }
  const newest = history.at(-1)!;
  return (
    (newest.endReason === 'done' || newest.endReason === null) &&
    prState(newest) === 'merged' &&
    mergedWithinWindow(newest, now)
  );
}

/** When its PR merged, else when the Attempt ended, else when it was last observed. */
function mergeTime(attempt: ProjectedAttempt): string {
  return stringOrNull(record(attempt.observed?.['pr'])['mergedAt']) ?? endOf(attempt);
}

function mergedWithinWindow(attempt: ProjectedAttempt, now: number): boolean {
  return now - Date.parse(mergeTime(attempt)) <= MERGED_WINDOW_MS;
}

/** When the Attempt ended; one ended by an annotation alone goes by its newest observation. */
function endOf(attempt: ProjectedAttempt): string {
  return attempt.ended?.ts ?? attempt.observed?.ts ?? attempt.started.ts;
}

function openReview(history: readonly ProjectedAttempt[]): ProjectedAttempt | undefined {
  return history.find((attempt) => attempt.review?.open === true);
}

/** The Attempt a Review is about: the one under Review, else the newest. */
function reviewSubject(history: readonly ProjectedAttempt[]): ProjectedAttempt | undefined {
  return openReview(history) ?? history.at(-1);
}

/** The Attempt a card's actions are about: the one in flight, else the Review's subject. */
function cardAttempt(history: readonly ProjectedAttempt[]): ProjectedAttempt | undefined {
  return history.find((attempt) => attempt.open) ?? reviewSubject(history);
}

function boardReview(history: readonly ProjectedAttempt[], resumes: ResumeStates): BoardReview | null {
  const subject = reviewSubject(history);
  if (subject === undefined) {
    return null;
  }
  const { review } = subject;
  const blocker = reviewBlocker(subject);
  const state = review === null ? null : resumes.ofReview(review, subject);
  return {
    id: review?.id ?? null,
    attempt: subject.id,
    open: review?.open ?? false,
    tier: review?.tier ?? null,
    route: review === null ? null : routeChoice(review.route),
    available: blocker === null,
    reason: blocker,
    resume: state?.resume ?? null,
    interrupted: state?.interrupted ?? false,
  };
}

function boardPr(attempt: ProjectedAttempt | undefined): BoardPr | null {
  const value = attempt?.observed?.['pr'];
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const pr = record(value);
  return {
    state: prState(attempt!),
    number: typeof pr['number'] === 'number' ? pr['number'] : null,
    url: stringOrNull(pr['url']),
    mergedAt: stringOrNull(pr['mergedAt']),
  };
}

/** The newest Attempt's PR when it saw one, else the Linked PR with the highest number. */
function prLinkOf(attemptPr: BoardPr | null, issue: Issue): BoardPrLink | null {
  if (attemptPr !== null) {
    return { number: attemptPr.number, url: attemptPr.url };
  }
  const linked = issue.linkedPrs.reduce<Issue['linkedPrs'][number] | null>(
    (newest, pr) => (newest === null || pr.number > newest.number ? pr : newest),
    null,
  );
  return linked === null ? null : { number: linked.number, url: linked.url };
}

/** A card before its PR readiness is judged. */
type Unjudged<T> = Omit<T, 'prReadiness'>;

/**
 * Each card with its PR readiness. The cards are built first, so that GitHub is asked once for
 * all of their PRs together.
 */
function withPrReadiness<T extends Pick<BoardTicket, 'issue' | 'pr' | 'prLink'>>(
  repo: string,
  cards: readonly T[],
  { histories, finished }: Pick<BoardState, 'histories' | 'finished'>,
  env: NodeJS.ProcessEnv,
  cwd: string,
  cache: GithubCache,
): Array<T & Pick<BoardTicket, 'prReadiness'>> {
  const read = cards.map((card) => {
    const history = historyOf(histories, card.issue);
    return { card, history, ref: openPrOf(repo, card.prLink, history) };
  });
  const facts = cache.prFacts(repo, read.flatMap(({ ref }) => (ref === null ? [] : [ref])), env, cwd);
  return read.map(({ card, history, ref }) => {
    if (ref === null) {
      return { ...card, prReadiness: null };
    }
    // A Refresh collects only an Attempt that isn't Settled.
    const collected = history.some((attempt) => !attempt.settled && seenPr(repo, attempt, ref) !== null);
    const prReadiness = judgePr(facts.get(prKey(ref)) ?? null, workOf(history, finished), collected ? 'attempt' : 'linked');
    return { ...card, prReadiness };
  });
}

/** The Attempt's snapshot of the PR `ref` names, or null when it saw another or none. */
function seenPr(repo: string, attempt: ProjectedAttempt, ref: PrRef): BoardPr | null {
  const seen = boardPr(attempt);
  const other = seen === null ? null : prRef(repo, seen);
  return other !== null && prKey(other) === prKey(ref) ? seen : null;
}

/** The PR a card links, unless an Attempt's snapshot already has it merged or closed. */
function openPrOf(repo: string, prLink: BoardPrLink | null, history: readonly ProjectedAttempt[]): PrRef | null {
  const ref = prLink === null ? null : prRef(repo, prLink);
  if (ref === null) {
    return null;
  }
  const over = history.some((attempt) => {
    const state = seenPr(repo, attempt, ref)?.state;
    return state === 'merged' || state === 'closed';
  });
  return over ? null : ref;
}

/** Which of a Ticket's work is still going on: In flight and not Finished. */
function workOf(history: readonly ProjectedAttempt[], finished: ReadonlySet<string>): PrWork {
  return {
    attempt: history.some((attempt) => attempt.open && !finished.has(attempt.id)),
    review: history.some((attempt) => attempt.review?.open === true && !finished.has(attempt.review.id)),
  };
}

/** What the event log knows of an issue `gh` can't give: the title its newest Attempt started with. */
function recordedIssue(repo: string, number: number, history: readonly ProjectedAttempt[]): Issue {
  const spec = record(history.at(-1)?.started['spec']);
  return {
    number,
    title: stringOrNull(spec['title']) ?? '',
    url: `https://github.com/${repo}/issues/${number}`,
    labels: [],
    parent: null,
    blockedBy: { nodes: [], totalCount: 0 },
    linkedPrs: [],
    closedSubIssues: 0,
  };
}

/** The PR numbers a Ticket's Attempts saw, oldest Attempt first, each once. Read from the event log alone. */
export function attemptPrNumbers(repo: string, issue: number, env: NodeJS.ProcessEnv): number[] {
  const history = historyOf(attemptsByIssue(repo, project(new EventStore({ env }).readEvents())), issue);
  const numbers = history.flatMap((attempt) => {
    const number = boardPr(attempt)?.number;
    return typeof number === 'number' ? [number] : [];
  });
  return [...new Set(numbers)];
}

/** The Project's Attempts for each issue, oldest start first. */
function attemptsByIssue(repo: string, projection: Projection): Map<number, ProjectedAttempt[]> {
  const result = new Map<number, ProjectedAttempt[]>();
  for (const attempt of projection.attempts) {
    if (attempt.repo !== repo || attempt.issue === null) continue;
    result.set(attempt.issue, [...(result.get(attempt.issue) ?? []), attempt]);
  }
  for (const history of result.values()) {
    history.sort((left, right) => left.started.ts.localeCompare(right.started.ts));
  }
  return result;
}

function historyOf(histories: Map<number, ProjectedAttempt[]>, issue: number): ProjectedAttempt[] {
  return histories.get(issue) ?? [];
}

/** When any of the Project's Attempts, Reviews, Planning or Retro sessions was last observed. */
function newestObservation(repo: string, projection: Projection): string | null {
  const observed = [
    ...projection.attempts
      .filter((attempt) => attempt.repo === repo)
      .flatMap((attempt) => [attempt.observed, attempt.review?.observed]),
    ...projection.recordedSessions
      .filter((session) => session.repo === repo)
      .map((session) => session.observed),
  ];
  return observed.reduce<string | null>(
    (newest, event) => (event != null && (newest === null || event.ts > newest) ? event.ts : newest),
    null,
  );
}

/** The kind of the open Planning session on each issue; the newest one when there are more. */
function openSessions(repo: string, projection: Projection): Map<number, PlanningKind> {
  const result = new Map<number, PlanningKind>();
  for (const session of projection.sessions) {
    if (session.repo === repo && session.issue !== null && session.kind !== null && session.open) {
      result.set(session.issue, session.kind);
    }
  }
  return result;
}

/** By stage, then as each stage lists them: by issue number, by longest wait, or newest merge first. */
function boardOrder(left: Unjudged<BoardTicket>, right: Unjudged<BoardTicket>): number {
  const byStage = TICKET_STAGES.indexOf(left.stage) - TICKET_STAGES.indexOf(right.stage);
  if (byStage !== 0) {
    return byStage;
  }
  let byTime = 0;
  if (left.stage !== 'planning' && left.stage !== 'ready') {
    byTime = (left.enteredAt ?? '').localeCompare(right.enteredAt ?? '');
    if (left.stage === 'merged') byTime = -byTime;
  }
  return byTime || left.issue - right.issue;
}
