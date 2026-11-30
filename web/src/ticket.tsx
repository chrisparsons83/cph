import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';

import {
  launchPlanning,
  ticketQuery,
  type BuildKind,
  type Cost,
  type TicketAttempt,
  type TicketDetail,
  type TicketPlanningSession,
  type TicketReview,
} from './api.ts';
import { AttemptPanel, reviewAction, useAttemptPanel } from './attempt-forms.tsx';
import { Badge } from './components/ui/badge.tsx';
import { Button } from './components/ui/button.tsx';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './components/ui/table.tsx';
import { duration, repoParams, routeName } from './display.ts';
import { IssueSections } from './issue-sections.tsx';
import { KIND_LABELS, LaunchView } from './launch-view.tsx';
import { TicketPrList } from './ticket-prs.tsx';
import { WorktreeKept } from './worktree.tsx';
import { useInvalidateAfterAction } from './invalidate.ts';
import { cn } from './lib/utils.ts';
import { DisagreementLine, GradeLine, RetroLine, useGrading } from './needs-lines.tsx';
import { notional, quotaCell, usd } from '../../src/report-format.ts';
import {
  CardActions,
  GradeText,
  PlanMenu,
  PrLine,
  ScoreLine,
  SessionNote,
  StageMeter,
  TicketChips,
  type CardAction,
} from './ticket-parts.tsx';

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
  const { map } = ticket;
  return (
    <article className="space-y-5" data-ticket={ticket.issue}>
      <header className="space-y-2">
        <Link to="/projects/$owner/$repo" params={repoParams(ticket.repo)} className="text-sm">
          ← {ticket.repo}
        </Link>
        <h2 className="break-words text-lg">
          <a href={ticket.url} target="_blank" rel="noreferrer">
            #{ticket.issue} {ticket.title}
          </a>
        </h2>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {ticket.stage !== null && <StageMeter stage={ticket.stage} />}
          {!ticket.onBoard && <Badge className="border-warning">off the board</Badge>}
          <ScoreLine ticket={ticket} className="contents" />
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {ticket.labels.map((label) => (
            <Badge key={label}>{label}</Badge>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <TicketChips ticket={ticket} />
          <WorktreeKept ticket={ticket} />
        </div>
        <TicketPrList repo={ticket.repo} issue={ticket.issue} attempts={ticket.attempts} />
        {ticket.worktreeRemovedAt !== null && (
          <p className="muted text-xs">
            Worktree removed <time dateTime={ticket.worktreeRemovedAt}>{new Date(ticket.worktreeRemovedAt).toLocaleString()}</time>
          </p>
        )}
      </header>

      {!ticket.onBoard && (
        <p className="rounded-md border border-warning px-3 py-2 text-sm">
          Off the board: the Project board no longer shows this Ticket, but its whole history is here.
        </p>
      )}
      {notice !== null && <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm">{notice}</p>}

      <IssueSections repo={ticket.repo} issue={ticket.issue} url={ticket.url} />

      <section aria-label="Actions" className="space-y-2">
        <h3 className="text-sm font-semibold">Actions</h3>
        {ticket.stage === 'planning' && map === null && (
          <PlanMenu
            issue={ticket.issue}
            session={ticket.session}
            onPlan={(action) => planning.mutate({ ...action, repo: ticket.repo })}
          />
        )}
        {ticket.stage === 'planning' && map !== null && (
          <div className="actions">
            <Button
              type="button"
              size="sm"
              aria-label={`Triage #${ticket.issue}`}
              disabled={ticket.session !== null}
              onClick={() => planning.mutate({ button: 'triage', repo: ticket.repo, issue: ticket.issue })}
            >
              Triage now
            </Button>
            <SessionNote session={ticket.session} />
          </div>
        )}
        {map !== null && (
          <div className="actions">
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Grill #${ticket.issue}`}
              disabled={ticket.session !== null}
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

      <TicketCostSection ticket={ticket} />
    </article>
  );
}

/** Every part of the Ticket's cost, then each Planning session that is one of them. */
function TicketCostSection({ ticket }: { ticket: TicketDetail }) {
  return (
    <section aria-label="Cost" className="space-y-2">
      <h3 className="text-sm font-semibold">Cost</h3>
      <p className="muted text-xs">
        Every Planning session, Attempt and Review about this Ticket, whenever each ran. The grader&rsquo;s spend is never part
        of it.
      </p>
      <Table className="ticket-cost">
        <TableHeader>
          <TableRow>
            <TableHead>Part</TableHead>
            <TableHead>7d quota</TableHead>
            <TableHead>DeepSeek $</TableHead>
            <TableHead>~notional $</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <CostRow label="Planning" part="planning" cost={ticket.cost.planning} />
          <CostRow label="Attempts" part="attempts" cost={ticket.cost.attempts} />
          <CostRow label="Reviews" part="reviews" cost={ticket.cost.reviews} />
          <CostRow label="Total" part="total" cost={ticket.cost.total} />
        </TableBody>
      </Table>
      {ticket.planning.length > 0 && (
        <div className="space-y-1">
          <h4 className="text-xs font-semibold">Planning sessions</h4>
          <Table className="planning-cost">
            <TableHeader>
              <TableRow>
                <TableHead>Session</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>Started</TableHead>
                <TableHead>Ended</TableHead>
                <TableHead>7d quota</TableHead>
                <TableHead>DeepSeek $</TableHead>
                <TableHead>~notional $</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {ticket.planning.map((session) => (
                <PlanningCostRow key={session.id} session={session} />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}

function CostRow({ label, part, cost }: { label: string; part: 'planning' | 'attempts' | 'reviews' | 'total'; cost: Cost }) {
  return (
    <TableRow data-cost={part}>
      <TableCell>{label}</TableCell>
      <CostCells cost={cost} />
    </TableRow>
  );
}

function PlanningCostRow({ session }: { session: TicketPlanningSession }) {
  return (
    <TableRow data-session={session.id}>
      <TableCell>{session.id}</TableCell>
      <TableCell>{session.kind ?? '-'}</TableCell>
      <TableCell>{new Date(session.startedAt).toLocaleString()}</TableCell>
      <TableCell>{session.endedAt === null ? '-' : new Date(session.endedAt).toLocaleString()}</TableCell>
      <CostCells cost={session.cost} />
    </TableRow>
  );
}

/** One cost's 7d quota, DeepSeek $ and ~notional $ cells, in the order the cost tables head them. */
function CostCells({ cost }: { cost: Cost }) {
  return (
    <>
      <TableCell>{quotaCell(cost.sevenDayPct)}</TableCell>
      <TableCell>{usd(cost.deepseekUSD)}</TableCell>
      <TableCell>{notional(cost.notionalCostUSD)}</TableCell>
    </>
  );
}

/** One Attempt's row: its Route, Grade, end, Blame and elapsed time, its Review, and its forms. */
function AttemptHistory({ attempt, onMessage }: { attempt: TicketAttempt; onMessage: (message: string | null) => void }) {
  const { panel, open, close } = useAttemptPanel(onMessage, attempt.needsMark ? 'mark' : null);
  const { reason } = attempt.review;
  const refused = attempt.escalation?.refused ?? null;
  const actions: CardAction[] = [];
  if (attempt.inFlight) {
    actions.push(
      { label: 'Done', onSelect: () => open('done') },
      { label: 'Escalate', onSelect: () => open('escalate'), disabled: refused !== null, title: refused ?? undefined },
      { label: 'Abandon', onSelect: () => open('abandon'), destructive: true },
    );
  }
  actions.push({ label: 'Mark', onSelect: () => open('mark') });
  actions.push(reviewAction(attempt.review, open));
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
        <Badge>
          <GradeText grade={attempt.grade} />
        </Badge>
        <span className="muted text-xs">{attempt.inFlight ? 'in flight' : (attempt.endReason ?? 'unmarked')}</span>
        <span className="text-xs">Blame {attempt.blame ?? 'none'}</span>
        <span className="muted text-xs">
          {attempt.inFlight ? `in flight for ${duration(attempt.elapsedMs)}` : `took ${duration(attempt.elapsedMs)}`}
        </span>
        <span className="ml-auto">
          <CardActions issue={attempt.issue} label={`Actions for ${attempt.ticket}`} actions={actions} />
        </span>
      </div>
      <p className="muted flex flex-wrap gap-x-3 text-xs">
        <span>started {new Date(attempt.startedAt).toLocaleString()}</span>
        {attempt.endedAt !== null && <span>ended {new Date(attempt.endedAt).toLocaleString()}</span>}
      </p>
      <p className="muted flex flex-wrap gap-x-3 text-xs" data-attempt-cost>
        <span>7d quota {quotaCell(attempt.cost.sevenDayPct)}</span>
        <span>DeepSeek {usd(attempt.cost.deepseekUSD)}</span>
        <span>{notional(attempt.cost.notionalCostUSD)}</span>
      </p>
      {attempt.pr !== null && <PrLine pr={attempt.pr} mergedAt={attempt.pr.mergedAt} />}
      {attempt.reviewRun !== null && <ReviewLine review={attempt.reviewRun} />}
      <AttemptNeeds attempt={attempt} />
      {attempt.escalation?.refused != null && <p className="muted text-xs">{attempt.escalation.refused}</p>}
      {reason !== null && <p className="muted text-xs">{reason}</p>}
      <AttemptPanel attempt={attempt} panel={panel} onClose={close} />
    </li>
  );
}

/** The lines this Attempt needs me for, as the Report's Needs you shows them. */
function AttemptNeeds({ attempt }: { attempt: TicketAttempt }) {
  const { disagreement, retroCandidate, awaitsGrading } = attempt;
  if (disagreement === null && retroCandidate === null && !awaitsGrading) {
    return null;
  }
  return (
    <div className="space-y-2 border-t border-border pt-2">
      {disagreement !== null && <DisagreementLine key={disagreement.run} attempt={attempt.id} disagreement={disagreement} />}
      {retroCandidate !== null && <RetroLine attempt={attempt.id} retro={retroCandidate} />}
      {awaitsGrading && <UngradedLine attempt={attempt.id} />}
    </div>
  );
}

function UngradedLine({ attempt }: { attempt: string }) {
  const grading = useGrading();
  return <GradeLine grading={grading} attempt={attempt} text={<span className="muted">No Grader verdict yet</span>} />;
}

/** The Review's own record, beside the Attempt's Grade and never blended into it. */
function ReviewLine({ review }: { review: TicketReview }) {
  const { result } = review;
  return (
    <p data-review={review.id} className="rounded-md border border-border bg-muted/40 p-2 text-xs">
      Review on {review.tier ?? routeName(review.route)} ·{' '}
      {review.open ? (
        `in flight for ${duration(review.elapsedMs)}`
      ) : (
        <>
          <GradeText grade={review.grade} />, took {duration(review.elapsedMs)}
        </>
      )}
      {result !== null && (
        <span>
          {' '}
          · fixed {result.fixed} · {result.judgementCalls} judgement call{result.judgementCalls === 1 ? '' : 's'}
          {result.applied !== null && ` · applied ${result.applied}`}
        </span>
      )}
      <span>
        {' '}
        · 7d quota {quotaCell(review.cost.sevenDayPct)} · DeepSeek {usd(review.cost.deepseekUSD)} ·{' '}
        {notional(review.cost.notionalCostUSD)}
      </span>
    </p>
  );
}
