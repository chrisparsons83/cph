import type { Board, TicketDetail } from '../../src/board.ts';
import type { IssueContent } from '../../src/issues.ts';
import type { AttemptRow } from '../../src/in-flight.ts';
import type { Project } from '../../src/orca.ts';
import type { GithubStatus } from '../../src/gh.ts';
import type { QuotaReadout } from '../../src/quota.ts';
import type { ReportModel } from '../../src/report.ts';
import type { GradingStatus, PageGradeRequest } from '../../src/ui-grade.ts';
import type { VersionStatus } from '../../src/ui-update.ts';
import type { PageRetroRequest, PageRetroResult, PageRulingRequest, PageRulingResult, PageSkipRequest, PageSkipResult } from '../../src/ui-needs.ts';
import type { Size } from '../../src/router.ts';
import type { PageRefreshRequest, PageRemoveWorktreeRequest, PageScoreRequest } from '../../src/ui-board.ts';
import type { PageIdeaRequest, PageIdeaResult } from '../../src/ui-idea.ts';
import type { PageRemoveWalkthroughWorktreeRequest, PageWalkthroughRequest, PageWalkthroughResult, PrsPage } from '../../src/ui-prs.ts';
import type { PageEndReason, PageEndRequest, PageEndResult, PageEscalateRequest, PageEscalateResult, PageMarkRequest, PageMarkResult } from '../../src/ui-end.ts';
import type {
  LaunchPick,
  PageLaunchRequest,
  PageLaunchResult,
  PagePlanningRequest,
  PagePlanningResult,
  PageReviewRequest,
  PageResumeRequest,
  PageResumeResult,
  PageReviewResult,
  ReviewPick,
} from '../../src/ui-launch.ts';

export type {
  AttemptRow,
  Board,
  LaunchPick,
  PageEndReason,
  PageEndRequest,
  PageEndResult,
  PageEscalateRequest,
  PageEscalateResult,
  PageIdeaResult,
  PageLaunchRequest,
  PageLaunchResult,
  PageMarkRequest,
  PageMarkResult,
  PagePlanningRequest,
  PagePlanningResult,
  PageResumeRequest,
  PageReviewRequest,
  PageReviewResult,
  Project,
  ReviewPick,
};
export type { GithubStatus };
export type { KeptWalkthroughWorktree, PageWalkthroughResult, PrRow, PrsPage } from '../../src/ui-prs.ts';
export type { OutsidePrGroup } from '../../src/outside-prs.ts';
export type { HeadroomLevel, QuotaLevel, QuotaReadout, WindowReadout } from '../../src/quota.ts';
export type { Blame, EndReason } from '../../src/attempt.ts';
export type { IssueComment, IssueContent, LinkedPr, PrSummary } from '../../src/issues.ts';
export type { BoardCard, BoardChild, BoardContainer, BoardKeptWorktree, BoardPr, BoardPrLink, BoardTicket, LastOutcome, TicketAttempt, TicketCost, TicketDetail, TicketPlanningSession, TicketReview } from '../../src/board.ts';
export type { Grade, OpenDisagreement, OpenRetroCandidate } from '../../src/projection.ts';
export type { PlanningKind } from '../../src/pending.ts';
export type { PlanningButton } from '../../src/planning.ts';
export type { Harness, RouteChoice } from '../../src/config.ts';
export type { MapCostRow, NeedsYouItem, ReportModel, TicketCostRow, TierRow } from '../../src/report.ts';
export type { Cost } from '../../src/cost.ts';
export type { Size } from '../../src/router.ts';

async function getJson<T>(path: string): Promise<T> {
  return readJson<T>(path, await fetch(path));
}

async function postJson<T>(path: string, payload: unknown): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return readJson<T>(path, response);
}

async function readJson<T>(path: string, response: Response): Promise<T> {
  const body = (await response.json()) as T & { error?: string };
  if (!response.ok) {
    throw new Error(body.error ?? `${path}: HTTP ${response.status}`);
  }
  return body;
}

export const projectsQuery = {
  queryKey: ['projects'],
  queryFn: () => getJson<{ projects: Project[] }>('/api/projects'),
};

export const inFlightQuery = {
  queryKey: ['in-flight'],
  queryFn: () => getJson<{ attempts: AttemptRow[] }>('/api/in-flight'),
};

/** Ended Attempts that may still need a Review, plus the last week's Settled ones. */
export const recentQuery = {
  queryKey: ['recent'],
  queryFn: () => getJson<{ attempts: AttemptRow[] }>('/api/recent'),
};

/** The report model over the last `days` days, as `cph report --json` gives it. */
export function reportQuery(days: number) {
  return {
    queryKey: ['report', days],
    queryFn: () => getJson<ReportModel>(`/api/report?days=${days}`),
  };
}

/** The Router's Review pick for an Attempt. */
export function reviewPickQuery(attempt: string) {
  return {
    queryKey: ['review-pick', attempt],
    queryFn: () => getJson<ReviewPick>(`/api/review-pick?attempt=${encodeURIComponent(attempt)}`),
  };
}

/** Starts a Review of an Attempt, in a new tab in its worktree. */
export function launchReview(request: PageReviewRequest): Promise<PageReviewResult> {
  return postJson<PageReviewResult>('/api/review', request);
}

/** Resumes an Attempt or a Review in its own conversation, in a new tab in its worktree. */
export function resumeWork(request: PageResumeRequest): Promise<PageResumeResult> {
  return postJson<PageResumeResult>('/api/resume', request);
}

/** The Project board as it is now: nothing is collected. */
export function boardQuery(repo: string) {
  return {
    queryKey: ['board', repo],
    queryFn: () => getJson<Board>(`/api/board?repo=${encodeURIComponent(repo)}`),
  };
}

/** One Ticket's whole Attempt, Review and PR history, whether or not the board lists it. */
export function ticketQuery(repo: string, issue: number) {
  return {
    queryKey: ['ticket', repo, issue],
    queryFn: () => getJson<TicketDetail>(`/api/ticket?repo=${encodeURIComponent(repo)}&issue=${String(issue)}`),
  };
}

/** The prefix of every Ticket's issue read, to invalidate them all, or one Project's with its repo after it. */
export const ISSUE_CONTENT_KEY = ['ticket-issue'] as const;

/**
 * A Ticket's issue as GitHub has it now: description, newest comments, Linked PRs and Attempt PRs. Kept apart
 * from the Ticket's own read so a failure here costs only this section. It refetches on window
 * focus, react-query's default, after a board Refresh, and after an action on the page.
 */
export function issueContentQuery(repo: string, issue: number) {
  return {
    queryKey: [...ISSUE_CONTENT_KEY, repo, issue],
    queryFn: () => getJson<IssueContent>(`/api/ticket/issue?repo=${encodeURIComponent(repo)}&issue=${String(issue)}`),
  };
}

/** Collects the Project's work, then answers with its board. */
export function refreshBoard(request: PageRefreshRequest): Promise<Board> {
  return postJson<Board>('/api/board/refresh', request);
}

/** Remove anyway: forces out a worktree that a Refresh kept, for a merged Ticket or a closed issue. */
export function removeWorktree(request: PageRemoveWorktreeRequest): Promise<{ removed: true }> {
  return postJson<{ removed: true }>('/api/worktree/remove', request);
}

/** Writes a Ticket's Size and Verifiable onto its issue. */
export function scoreTicket(request: PageScoreRequest): Promise<PageScoreRequest> {
  return postJson<PageScoreRequest>('/api/score', request);
}

/** The Router's pick for an issue, given any scores entered on the page for missing labels. */
export function pickQuery(repo: string, issue: number, size: Size | null, verifiable: boolean | null) {
  const params = new URLSearchParams({ repo, issue: String(issue) });
  if (size !== null) params.set('size', size.toLowerCase());
  if (verifiable !== null) params.set('verifiable', verifiable ? 'yes' : 'no');
  return {
    queryKey: ['pick', repo, issue, size, verifiable],
    queryFn: () => getJson<LaunchPick>(`/api/pick?${params.toString()}`),
  };
}

/** Creates a `needs-triage` issue from the New idea page. */
export function createIdea(request: PageIdeaRequest): Promise<PageIdeaResult> {
  return postJson<PageIdeaResult>('/api/idea', request);
}

/** Starts a Planning session on the fixed Planning Route: Grill, Triage, Diagnose or wayfinder. */
export function launchPlanning(request: PagePlanningRequest): Promise<PagePlanningResult> {
  return postJson<PagePlanningResult>('/api/planning', request);
}

export function launch(request: PageLaunchRequest): Promise<PageLaunchResult> {
  return postJson<PageLaunchResult>('/api/launch', request);
}

/** Ends an in-flight Attempt as done or abandoned. */
export function endAttempt(request: PageEndRequest): Promise<PageEndResult> {
  return postJson<PageEndResult>('/api/end', request);
}

/** Escalates an in-flight Attempt, opening the next Attempt in Orca. */
export function escalateAttempt(request: PageEscalateRequest): Promise<PageEscalateResult> {
  return postJson<PageEscalateResult>('/api/escalate', request);
}

/** Records a correction to an Attempt's end. */
export function markAttempt(request: PageMarkRequest): Promise<PageMarkResult> {
  return postJson<PageMarkResult>('/api/mark', request);
}

/** The grading run the page started, if one is going, and why the last one failed. */
export const gradingQuery = {
  queryKey: ['grading'],
  queryFn: () => getJson<GradingStatus>('/api/grading'),
};

/** How often the header rereads the Claude quota. */
const QUOTA_POLL_MS = 60_000;

/** The header's quota readout; null with no quota samples, which hides it. */
export const quotaQuery = {
  queryKey: ['quota'],
  queryFn: () => getJson<{ readout: QuotaReadout | null }>('/api/quota'),
  refetchInterval: QUOTA_POLL_MS,
};

/** How often the header rereads cph's GitHub calls and GitHub's budget; the server reads the budget at most once a minute. */
const GITHUB_POLL_MS = 30_000;

/** cph's `gh` calls this hour, GitHub's remaining budget, and whether cph is holding off GitHub. */
export const githubQuery = {
  queryKey: ['github'],
  queryFn: () => getJson<GithubStatus>('/api/github'),
  refetchInterval: GITHUB_POLL_MS,
};

/** How often a visible page asks whether anything it shows has changed. */
const CHANGES_POLL_MS = 30_000;

/**
 * The store's revision, which moves when anything the board, a Ticket or In flight shows has
 * changed. Asked for while the page is visible, and again on focus and on reconnect; a failed
 * check is just tried again on the next tick, so a phone that slept or lost its network catches up.
 */
export const changesQuery = {
  queryKey: ['changes'],
  queryFn: () => getJson<{ revision: string }>('/api/changes'),
  refetchInterval: CHANGES_POLL_MS,
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: 'always' as const,
  refetchOnReconnect: 'always' as const,
  retry: false,
};

/** How often the page asks which build `cph ui` is serving. */
const VERSION_POLL_MS = 5000;

/** The commit `cph ui` was built from, and the newer one it failed to build, if any. */
export const versionQuery = {
  queryKey: ['version'],
  queryFn: () => getJson<VersionStatus>('/api/version'),
  refetchInterval: VERSION_POLL_MS,
  refetchIntervalInBackground: true,
};

/** Starts `cph grade`, over one Attempt or every one that needs it. */
export function grade(request: PageGradeRequest): Promise<GradingStatus> {
  return postJson<GradingStatus>('/api/grade', request);
}

/** Starts a Retro session for a Retro candidate. */
export function startRetro(request: PageRetroRequest): Promise<PageRetroResult> {
  return postJson<PageRetroResult>('/api/retro', request);
}

/** Clears a Retro candidate for good, with no Retro session. */
export function skipRetro(request: PageSkipRequest): Promise<PageSkipResult> {
  return postJson<PageSkipResult>('/api/retro/skip', request);
}

/** Records a Grade ruling on a Grader disagreement. */
export function ruleGrade(request: PageRulingRequest): Promise<PageRulingResult> {
  return postJson<PageRulingResult>('/api/ruling', request);
}

/** Every Outside PR across Orca's Projects, as the server's GitHub cache has it; the nav's count reads it too. */
export const prsQuery = {
  queryKey: ['prs'],
  queryFn: () => getJson<PrsPage>('/api/prs'),
};

/** The PRs page's Refresh: asks GitHub again, and removes merged or closed PRs' Walkthrough worktrees. */
export function refreshPrs(): Promise<PrsPage> {
  return postJson<PrsPage>('/api/prs/refresh', {});
}

/** Starts a Walkthrough (`/review-pr N`) of one Outside PR, in a fresh worktree. */
export function startWalkthrough(request: PageWalkthroughRequest): Promise<PageWalkthroughResult> {
  return postJson<PageWalkthroughResult>('/api/prs/review', request);
}

/** Remove anyway: ends any Walkthrough open in a kept Walkthrough worktree, then forces it out. */
export function removeWalkthroughWorktree(request: PageRemoveWalkthroughWorktreeRequest): Promise<{ removed: true }> {
  return postJson<{ removed: true }>('/api/prs/worktree/remove', request);
}
