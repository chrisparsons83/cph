import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { issueContentQuery, type IssueComment, type IssueContent, type TicketAttempt } from './api.ts';
import { Button } from './components/ui/button.tsx';
import { relativeTime } from './display.ts';
import { cn } from './lib/utils.ts';

/** A description longer than this, in characters of text, starts collapsed. */
const LONG_DESCRIPTION = 1_200;

/**
 * The Ticket's issue as GitHub has it now: its Description, then its Comments. When it can't be
 * read, one Issue section says so instead, and the rest of the page is untouched.
 */
export function IssueSections({ repo, issue, url }: { repo: string; issue: number; url: string }) {
  const { data, error } = useQuery(issueContentQuery(repo, issue));
  if (error) {
    return (
      <section aria-label="Issue" className="space-y-1 text-sm">
        <p className="danger">Couldn&rsquo;t read the issue: {error.message}</p>
        <a href={url} target="_blank" rel="noreferrer">
          Open #{issue} on GitHub
        </a>
      </section>
    );
  }
  if (data === undefined) {
    return (
      <section aria-label="Issue">
        <p className="muted text-sm">Loading the issue…</p>
      </section>
    );
  }
  const older = data.commentCount - data.comments.length;
  return (
    <>
      <section aria-label="Description" className="space-y-2">
        <h3 className="text-sm font-semibold">Description</h3>
        <Description html={data.bodyHTML} />
      </section>
      <section aria-label="Comments" className="space-y-2">
        <h3 className="text-sm font-semibold">Comments</h3>
        {older > 0 && (
          <a href={data.url} target="_blank" rel="noreferrer" className="text-xs">
            {older} older comment{older === 1 ? '' : 's'} on GitHub
          </a>
        )}
        {data.comments.length === 0 ? (
          <p className="muted text-sm">No comments.</p>
        ) : (
          <ol className="space-y-3">
            {data.comments.map((comment) => (
              <Comment key={comment.url} comment={comment} />
            ))}
          </ol>
        )}
      </section>
    </>
  );
}

function Description({ html }: { html: string }) {
  const long = textLength(html) > LONG_DESCRIPTION;
  const [collapsed, setCollapsed] = useState(long);
  if (html.trim() === '') {
    return <p className="muted text-sm">No description.</p>;
  }
  return (
    <div className="space-y-1">
      <div
        data-collapsed={String(collapsed)}
        className={cn('issue-html', collapsed && 'max-h-64 overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]')}
        // GitHub's bodyHTML is already sanitized by GitHub.
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {long && (
        <Button type="button" variant="link" size="sm" className="h-auto px-0" onClick={() => setCollapsed(!collapsed)}>
          {collapsed ? 'Show more' : 'Show less'}
        </Button>
      )}
    </div>
  );
}

function Comment({ comment }: { comment: IssueComment }) {
  return (
    <li data-comment className="card-row space-y-1 py-2">
      <p className="muted flex flex-wrap gap-x-2 text-xs">
        <span className="font-semibold text-foreground">{comment.author ?? 'ghost'}</span>
        <a href={comment.url} target="_blank" rel="noreferrer" title={new Date(comment.createdAt).toLocaleString()}>
          <time dateTime={comment.createdAt}>{relativeTime(comment.createdAt)}</time>
        </a>
      </p>
      {/* GitHub's bodyHTML is already sanitized by GitHub. */}
      <div className="issue-html" dangerouslySetInnerHTML={{ __html: comment.bodyHTML }} />
    </li>
  );
}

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
      url: pr.url === '' ? (known?.url ?? null) : pr.url,
      title: pr.title ?? known?.title ?? null,
      state: prStateOf(pr.state) ?? known?.state ?? null,
      mergedAt: known?.mergedAt ?? null,
    });
  }
  return [...byNumber.values()].sort((left, right) => right.number - left.number);
}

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

/** How much text the HTML holds, tags aside. */
function textLength(html: string): number {
  return html.replace(/<[^>]*>/g, '').length;
}
