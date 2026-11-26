import { readBoard, readTicket, refreshBoard, type Board, type TicketDetail } from './board.js';
import { objectBody, parseIssue, parseRepo, type Context } from './ui-launch.js';

/** What the page's Refresh button sends. */
export interface PageRefreshRequest {
  repo: string;
}

/** `GET /api/board?repo=`: the Project board as the store and `gh` have it now. */
export function boardForPage(url: URL, context: Context): Board {
  return readBoard(parseRepo(url.searchParams.get('repo')), context.env, context.cwd);
}

/** `POST /api/board/refresh`: collects that Project's work and answers with its board. */
export function refreshFromPage(body: unknown, context: Context): Board {
  const { repo } = objectBody(body, 'the refresh');
  return refreshBoard(parseRepo(repo), context.env, context.cwd);
}

/** `GET /api/ticket?repo=&issue=`: one Ticket's whole history, on the board or long off it. */
export function ticketForPage(url: URL, context: Context): TicketDetail {
  return readTicket(
    parseRepo(url.searchParams.get('repo')),
    parseIssue(url.searchParams.get('issue')),
    context.env,
    context.cwd,
  );
}
