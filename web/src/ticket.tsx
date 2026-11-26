import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';

import {
  launchPlanning,
  ticketQuery,
  type BuildKind,
  type TicketAttempt,
  type TicketDetail,
  type TicketReview,
} from './api.ts';
import { AttemptPanel, useAttemptPanel } from './attempt-forms.tsx';
import { PrLine, TicketChips } from './board.tsx';
import { Badge } from './components/ui/badge.tsx';
import { Button } from './components/ui/button.tsx';
import { duration, routeName } from './display.ts';
import { KIND_LABELS, LaunchView } from './launch-view.tsx';
import { useInvalidateAfterAction } from './invalidate.ts';
import { cn } from './lib/utils.ts';

/** The Ticket detail route's page: one Ticket's whole history, whether or not the board lists it. */
export function TicketPage({ repo, issue }: { repo: string; issue: number }) {
  if (!Number.isInteger(issue) || issue < 1) {
    return <p className="danger">A Ticket's number must be a positive integer.</p>;
  }
  return <TicketDetailView repo={repo} issue={issue} />;
}

function TicketDetailView({ repo, issue }: { repo: string; issue: number }) {
  const { data, error } = useQuery(ticketQuery(repo, issue));
  if (error) return <p className="danger">{error.message}</p>;
  if (data === undefined) return <p className="muted">Loading the Ticket…</p>;
  return <TicketView ticket={data} />;
}

function TicketView({ ticket }: { ticket: TicketDetail }) {
  const invalidate = useInvalidateAfterAction();
  const [launchKind, setLaunchKind] = useState<BuildKind | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const planning = useMutation({
    mutationFn: launchPlanning,
    onMutate: () => setNotice(null),
    onSuccess: (result) => {
      invalidate();
      setNotice(`${result.prompt} on the Planning Route. Opening in Orca…`);
    },
  });
  const [owner = '', name = ''] = ticket.repo.split('/');
  const { score, blockers, map } = ticket;
  return (
    <article className="space-y-5" data-ticket={ticket.issue}>
      <header className="space-y-2">
        <Link to="/projects/$owner/$repo" params={{ owner, repo: name }} className="text-sm">
          ← {ticket.repo}
        </Link>
        <h2 className="break-words text-lg">
          <a href={ticket.url} target="_blank" rel="noreferrer">
            #{ticket.issue} {ticket.title}
          </a>
        </h2>
        <p className="flex flex-wrap items-center gap-2 text-sm">
          {ticket.stage !== null && <Badge>{ticket.stage}</Badge>}
          {!ticket.onBoard && <Badge className="border-warning">off the board</Badge>}
          <span>{score.unscored ? 'unscored' : `${score.size} · ${score.verifiable ? 'verifiable' : 'not verifiable'}`}</span>
          <span>Starting Tier {ticket.startingTier.name}</span>
          {blockers.allClosed ? (
            <span className="muted">no open blockers</span>
          ) : (
            <span className="danger">
              blocked{blockers.open.length > 0 ? ` by ${blockers.open.map((blocker) => `#${blocker.number}`).join(', ')}` : ''}
            </span>
          )}
        </p>
        <div className="flex flex-wrap items-center gap-1">
          {ticket.labels.map((label) => (
            <Badge key={label}>{label}</Badge>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <TicketChips ticket={ticket} />
        </div>
        <PrLine pr={ticket.pr} mergedAt={ticket.stage === 'merged' ? ticket.enteredAt : null} />
      </header>

      {!ticket.onBoard && (
        <p className="rounded-md border border-warning px-3 py-2 text-sm">
          Off the board: the Project board no longer shows this Ticket, but its whole history is here.
        </p>
      )}
      {notice !== null && <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm">{notice}</p>}

      <section aria-label="Actions" className="space-y-2">
        <h3 className="text-sm font-semibold">Actions</h3>
        {ticket.stage === 'planning' && (
          <div className="actions">
            <Button
              type="button"
              size="sm"
              aria-label={`Triage #${ticket.issue}`}
              disabled={ticket.session !== null}
              title={ticket.session === null ? undefined : `a ${ticket.session} session is already open`}
              onClick={() => planning.mutate({ button: 'triage', repo: ticket.repo, issue: ticket.issue })}
            >
              Triage now
            </Button>
            {ticket.session !== null && <span className="muted text-xs">a {ticket.session} session is open</span>}
          </div>
        )}
        {map !== null && (
          <div className="actions">
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Grill #${ticket.issue}`}
              onClick={() => planning.mutate({ button: 'grill', repo: ticket.repo, map, issue: ticket.issue })}
            >
              Grill
            </Button>
          </div>
        )}
        {ticket.stage === 'ready' && (
          <div className="actions">
            {ticket.kinds.map((kind, index) => (
              <Button key={kind} type="button" variant={index === 0 ? 'default' : 'outline'} size="sm" onClick={() => setLaunchKind(kind)}>
                {KIND_LABELS[kind]}
              </Button>
            ))}
          </div>
        )}
        {launchKind !== null && (
          <LaunchView
            key={launchKind}
            repo={ticket.repo}
            issue={ticket.issue}
            kind={launchKind}
            onCancel={() => setLaunchKind(null)}
            onLaunched={(result) => {
              setLaunchKind(null);
              setNotice(`${KIND_LABELS[result.kind]} ${result.key} on ${result.tier ?? routeName(result.route)}. Opening in Orca…`);
            }}
          />
        )}
        {planning.error && <p className="danger text-xs">{planning.error.message}</p>}
        {ticket.stage !== 'planning' && ticket.stage !== 'ready' && map === null && ticket.attempts.length === 0 && (
          <p className="muted text-sm">No action applies to this Ticket right now.</p>
        )}
      </section>

      <section aria-label="Attempts" className="space-y-2">
        <h3 className="text-sm font-semibold">Attempts</h3>
        {ticket.attempts.length === 0 ? (
          <p className="muted text-sm">No Attempts yet.</p>
        ) : (
          <ol className="space-y-2">
            {ticket.attempts.map((attempt) => (
              <AttemptHistory key={attempt.id} attempt={attempt} onMessage={setNotice} />
            ))}
          </ol>
        )}
      </section>
    </article>
  );
}

/** One Attempt's row: its Route, Grade, end, Blame and elapsed time, its Review, and its forms. */
function AttemptHistory({ attempt, onMessage }: { attempt: TicketAttempt; onMessage: (message: string | null) => void }) {
  const { panel, open, close } = useAttemptPanel(onMessage, attempt.needsMark ? 'mark' : null);
  const { available, reason } = attempt.review;
  return (
    <li
      data-attempt={attempt.id}
      className={cn(
        'card-row space-y-2 py-2 text-sm',
        // Utilities, so the warning edge beats the card-row component border.
        attempt.needsMark && 'needs-mark border-l-2 border-l-warning pl-2',
      )}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <strong>{attempt.tier ?? 'Off-Ladder'}</strong>
        <span className="muted text-xs break-all">{routeName(attempt.route)}</span>
        <Badge>{attempt.grade ?? 'ungraded'}</Badge>
        <span className="muted text-xs">{attempt.inFlight ? 'in flight' : (attempt.endReason ?? 'unmarked')}</span>
        <span className="text-xs">Blame {attempt.blame ?? 'none'}</span>
        <span className="muted text-xs">
          {attempt.inFlight ? `in flight for ${duration(attempt.elapsedMs)}` : `took ${duration(attempt.elapsedMs)}`}
        </span>
      </div>
      <p className="muted flex flex-wrap gap-x-3 text-xs">
        <span>started {new Date(attempt.startedAt).toLocaleString()}</span>
        {attempt.endedAt !== null && <span>ended {new Date(attempt.endedAt).toLocaleString()}</span>}
      </p>
      {attempt.pr !== null && <PrLine pr={attempt.pr} mergedAt={attempt.pr.mergedAt} />}
      {attempt.reviewRun !== null && <ReviewLine review={attempt.reviewRun} />}
      <div className="actions">
        {attempt.inFlight && (
          <>
            <Button type="button" size="sm" onClick={() => open('done')}>
              Done
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={(attempt.escalation?.refused ?? null) !== null}
              title={attempt.escalation?.refused ?? undefined}
              onClick={() => open('escalate')}
            >
              Escalate
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => open('abandon')}>
              Abandon
            </Button>
          </>
        )}
        <Button type="button" variant="ghost" size="sm" onClick={() => open('mark')}>
          Mark
        </Button>
        {!attempt.inFlight && (
          <Button type="button" variant={available ? 'default' : 'outline'} size="sm" disabled={!available} title={reason ?? undefined} onClick={() => open('review')}>
            Review
          </Button>
        )}
      </div>
      {attempt.escalation?.refused != null && <p className="muted text-xs">{attempt.escalation.refused}</p>}
      {!attempt.inFlight && reason !== null && <p className="muted text-xs">{reason}</p>}
      <AttemptPanel attempt={attempt} panel={panel} onClose={close} />
    </li>
  );
}

/** The Review's own record, beside the Attempt's Grade and never blended into it. */
function ReviewLine({ review }: { review: TicketReview }) {
  const { result } = review;
  return (
    <p data-review={review.id} className="rounded-md border border-border bg-muted/40 p-2 text-xs">
      Review on {review.tier ?? routeName(review.route)} ·{' '}
      {review.open ? `in flight for ${duration(review.elapsedMs)}` : `${review.grade ?? 'ungraded'}, took ${duration(review.elapsedMs)}`}
      {result !== null && (
        <span>
          {' '}
          · fixed {result.fixed} · {result.judgementCalls} judgement call{result.judgementCalls === 1 ? '' : 's'}
          {result.applied !== null && ` · applied ${result.applied}`}
        </span>
      )}
    </p>
  );
}
