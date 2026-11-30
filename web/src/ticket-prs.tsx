import { useQuery } from '@tanstack/react-query';

import { issueContentQuery, type IssueContent, type TicketAttempt } from './api.ts';

/** One of a Ticket's PRs, from an Attempt, a Linked PR, or both. */
export interface TicketPr {
  number: number;
  url: string | null;
  title: string | null;
  state: 'open' | 'merged' | 'closed' | null;
  mergedAt: string | null;
}

/**
 * Every PR the Ticket has: its Attempts' PRs plus its Linked PRs, once each by number, newest
 * first. GitHub's live title and state (`live`, once read) beat an Attempt's older snapshot.
 */
export function ticketPrs(
  attempts: readonly TicketAttempt[],
  live: Pick<IssueContent, 'linkedPrs' | 'attemptPrs'> | undefined,
): TicketPr[] {
  const byNumber = new Map<number, TicketPr>();
  for (const { pr } of attempts) {
    if (pr?.number == null) continue;
    byNumber.set(pr.number, { number: pr.number, url: pr.url, title: null, state: prStateOf(pr.state), mergedAt: pr.mergedAt });
  }
  for (const pr of [...(live?.attemptPrs ?? []), ...(live?.linkedPrs ?? [])]) {
    const known = byNumber.get(pr.number);
    byNumber.set(pr.number, {
      number: pr.number,
      url: pr.url ?? known?.url ?? null,
      title: pr.title ?? known?.title ?? null,
      state: prStateOf(pr.state) ?? known?.state ?? null,
      mergedAt: known?.mergedAt ?? null,
    });
  }
  return [...byNumber.values()].sort((left, right) => right.number - left.number);
}

/** A snapshot's lower-case state, or GitHub's upper-case one, as the list shows it. */
function prStateOf(state: string | null): TicketPr['state'] {
  const lowered = state?.toLowerCase();
  return lowered === 'open' || lowered === 'merged' || lowered === 'closed' ? lowered : null;
}

/** The Ticket's PRs, each with its number linked, title and state. */
export function TicketPrList({ repo, issue, attempts }: { repo: string; issue: number; attempts: readonly TicketAttempt[] }) {
  // Shares the issue sections' read; until it lands, or when it fails, the Attempts' PRs still show.
  const { data } = useQuery(issueContentQuery(repo, issue));
  const prs = ticketPrs(attempts, data);
  if (prs.length === 0) {
    return null;
  }
  return (
    <ul aria-label="PRs" className="space-y-0.5 text-xs">
      {prs.map((pr) => (
        <li key={pr.number} className="flex flex-wrap gap-x-2">
          {pr.url === null ? <span>PR #{pr.number}</span> : (
            <a href={pr.url} target="_blank" rel="noreferrer">
              PR #{pr.number}
            </a>
          )}
          {pr.title !== null && <span>{pr.title}</span>}
          {pr.state !== null && <span className="muted">{pr.state}</span>}
          {pr.state === 'merged' && pr.mergedAt !== null && (
            <span className="muted">
              <time dateTime={pr.mergedAt}>{new Date(pr.mergedAt).toLocaleString()}</time>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
