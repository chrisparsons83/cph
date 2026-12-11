import { attemptPrNumbers, readBoard, readTicket, refreshBoard, type Board, type TicketDetail } from './board.js';
import { writeScore, type IssueContent } from './issues.js';
import { isSize, type CompleteScore } from './router.js';
import { EventStore } from './store.js';
import { BadRequest, objectBody, parseIssue, parseRepo, type Context } from './ui-launch.js';
import { NotRemovable, removeKeptWorktree } from './worktree-cleanup.js';

/** What the page's Refresh button sends. */
export interface PageRefreshRequest {
  repo: string;
}

/** `GET /api/board?repo=`: the Project board as the store and `gh` have it now. */
export function boardForPage(url: URL, context: Context): Board {
  return readBoard(parseRepo(url.searchParams.get('repo')), context.env, context.cwd, Date.now(), context.cache);
}

/** `POST /api/board/refresh`: collects that Project's work and answers with its board. */
export function refreshFromPage(body: unknown, context: Context): Board {
  const { repo } = objectBody(body, 'the refresh');
  return refreshBoard(parseRepo(repo), context.env, context.cwd, context.cache);
}

/** `GET /api/ticket?repo=&issue=`: one Ticket's whole history, on the board or long off it. */
export function ticketForPage(url: URL, context: Context): TicketDetail {
  return readTicket(
    parseRepo(url.searchParams.get('repo')),
    parseIssue(url.searchParams.get('issue')),
    context.env,
    context.cwd,
    Date.now(),
    context.cache,
  );
}

/** `GET /api/ticket/issue?repo=&issue=`: the issue's description, comments, Linked PRs and Attempt PRs, live from GitHub. */
export function issueContentForPage(url: URL, context: Context): IssueContent {
  const repo = parseRepo(url.searchParams.get('repo'));
  const issue = parseIssue(url.searchParams.get('issue'));
  return context.cache.issueContent(repo, issue, context.env, context.cwd, attemptPrNumbers(repo, issue, context.env));
}

/** What the page's Score form sends: both of the Router's inputs for one Ticket. */
export interface PageScoreRequest extends CompleteScore {
  repo: string;
  issue: number;
}

/** `POST /api/score`: writes a Ticket's Size and Verifiable onto its issue. Nothing is logged. */
export function scoreFromPage(body: unknown, context: Context): PageScoreRequest {
  const value = objectBody(body, 'the score');
  const repo = parseRepo(value['repo']);
  const issue = parseIssue(typeof value['issue'] === 'number' ? String(value['issue']) : null);
  const { size, verifiable } = value;
  if (!isSize(size)) {
    throw new BadRequest('size must be S, M or L');
  }
  if (typeof verifiable !== 'boolean') {
    throw new BadRequest('verifiable must be true or false');
  }
  try {
    writeScore(repo, issue, { size, verifiable }, context.env, context.cwd);
  } finally {
    context.cache.expireTicket(repo, issue);
  }
  return { repo, issue, size, verifiable };
}

/** What the page's Remove anyway sends, once confirmed: one Ticket whose worktree a Refresh kept. */
export interface PageRemoveWorktreeRequest {
  repo: string;
  issue: number;
}

/** `POST /api/worktree/remove`: removes a kept worktree with `--force` and deletes its branch. */
export function removeWorktreeFromPage(body: unknown, context: Context): { removed: true } {
  const value = objectBody(body, 'the removal');
  const repo = parseRepo(value['repo']);
  const issue = parseIssue(typeof value['issue'] === 'number' ? String(value['issue']) : null);
  try {
    return removeKeptWorktree(new EventStore({ env: context.env }), repo, issue, context.env, context.cwd);
  } catch (error) {
    throw error instanceof NotRemovable ? new BadRequest(error.message) : error;
  } finally {
    // Removing the worktree can leave the issue's own state behind a closed lookup; read it again.
    context.cache.expireTicket(repo, issue);
  }
}
