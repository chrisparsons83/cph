import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';

import {
  boardQuery,
  ISSUE_CONTENT_KEY,
  launchPlanning,
  refreshBoard,
  type AttemptRow,
  type BoardCard,
  type BoardChild,
  type BoardContainer,
  type BoardKeptWorktree,
  type BoardTicket,
  type PageIdeaResult,
} from './api.ts';
import { Badge } from './components/ui/badge.tsx';
import { Button } from './components/ui/button.tsx';
import { boardGroups, countsAsTicket, inRail, isBlocked, onFrontier, type BoardGroup, type GroupEntry } from './board-groups.ts';
import { duration, relativeTime, repoParams, routeName } from './display.ts';
import { WorktreeKept } from './worktree.tsx';
import { useInvalidateAfterAction, useInvalidateAttempts } from './invalidate.ts';
import { cn } from './lib/utils.ts';
import { blockedReason, useTicketStageActions, type Plan } from './stage-actions.tsx';
import {
  FinishedChip,
  InterruptedChip,
  NEEDS_YOU_FLAGS,
  PrLine,
  ReadinessChip,
  ScoreLine,
  SessionChip,
  StageMeter,
  STAGE_BG,
  STAGE_EDGE,
  STAGE_LABELS,
  TICKET_STAGES,
  TicketChips,
} from './ticket-parts.tsx';

/** Whether any Needs-you flag decorates a Ticket. */
function flagged({ needsYou }: BoardTicket): boolean {
  return NEEDS_YOU_FLAGS.some((flag) => needsYou[flag]);
}

/** A card is keyed by its stage and Attempt, so a change of either closes what it had open. */
function cardKey(ticket: BoardTicket): string {
  return `${ticket.issue}-${ticket.stage}-${ticket.attempt?.id}`;
}

/**
 * One Project's open work: each map and spec as a group of its children, Frontier first, then the
 * Other Tickets. Each Ticket is one card carrying its stage meter. The stage rail counts the whole
 * flow and can narrow the board to one stage. Refresh is what sweeps the Project; reading it
 * collects nothing.
 */
export function ProjectBoard({ repo }: { repo: string }) {
  const { data, error } = useQuery(boardQuery(repo));
  const invalidate = useInvalidateAfterAction();
  const created = useLocation({ select: (location) => location.state.created });
  /** What the last action did, until the next one; at first, the New idea that led back here. */
  const [notice, setNotice] = useState<ReactNode>(() => (created === undefined ? null : <CreatedNotice repo={repo} created={created} />));
  /** The one stage the list is narrowed to, or null for all of them. */
  const [stage, setStage] = useState<BoardTicket['stage'] | null>(null);
  const planning = useMutation({
    mutationFn: launchPlanning,
    onMutate: () => setNotice(null),
    onSuccess: (result) => {
      invalidate();
      setNotice(`${result.prompt} on the Planning Route. Opening in Orca…`);
    },
  });
  const plan: Plan = (request) => planning.mutate({ ...request, repo });

  if (data === undefined) return error ? <p className="danger">{error.message}</p> : <p className="muted">Loading the board…</p>;
  const shown = data.tickets.filter((ticket) => inRail(ticket, stage));
  const needsYou = shown.filter(flagged).length;
  const groups = boardGroups(data.tickets, data.containers, stage);
  return (
    <div className="space-y-4">
      <BoardToolbar repo={repo} asOf={data.asOf} onPlan={plan} />
      {error && <p className="danger text-sm">{error.message}</p>}
      {planning.error && <p className="danger text-sm">{planning.error.message}</p>}
      {notice !== null && <Notice>{notice}</Notice>}
      <StageRail tickets={data.tickets} selected={stage} onSelect={setStage} />
      <section aria-label="Tickets" className="space-y-2">
        <header className="flex flex-wrap items-center gap-2">
          <h2 className="mr-auto">
            {stage === null ? 'All Tickets' : STAGE_LABELS[stage]} <span className="muted font-normal">{shown.filter(countsAsTicket).length}</span>
          </h2>
          <Badge className={needsYou === 0 ? 'muted' : 'border-warning'}>{needsYou} needs you</Badge>
        </header>
        {groups.length === 0 ? (
          <p className="muted text-sm">{stage === null ? 'No Tickets on the board.' : `No Tickets in ${STAGE_LABELS[stage].toLowerCase()}.`}</p>
        ) : (
          groups.map((group) => (
            <Group key={group.container?.number ?? 'other'} repo={repo} group={group} onPlan={plan} onMessage={setNotice} />
          ))
        )}
      </section>
      <KeptWorktrees repo={repo} kept={data.keptWorktrees} />
    </div>
  );
}

/** Worktrees a Refresh kept for closed issues, which have no card to say so on. Nothing when there are none. */
function KeptWorktrees({ repo, kept }: { repo: string; kept: BoardKeptWorktree[] }) {
  if (kept.length === 0) return null;
  return (
    <section aria-label="Kept worktrees" className="space-y-1.5">
      <h3 className="text-sm">Kept worktrees of closed issues</h3>
      <ul className="space-y-1.5">
        {kept.map((row) => (
          <li key={row.issue} data-kept={row.issue} className="card-row flex flex-wrap items-center gap-2 text-sm">
            <TicketLink repo={repo} issue={row.issue} title={row.title} />
            <WorktreeKept ticket={{ repo, issue: row.issue, worktreeKept: row.reason, worktreeRemovable: row.removable }} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** One map's or spec's children, or the Other Tickets, under a header. */
function Group({
  repo,
  group,
  onPlan,
  onMessage,
}: {
  repo: string;
  group: BoardGroup;
  onPlan: Plan;
  onMessage: (message: string | null) => void;
}) {
  const { container, entries } = group;
  return (
    <section data-group={container?.number ?? 'other'} className="space-y-1.5">
      {container === null ? <h3 className="text-sm">Other Tickets</h3> : <GroupHeader container={container} />}
      {entries.length > 0 && (
        <ul className="space-y-1.5">
          {entries.map((entry) =>
            entry.kind === 'card' ? (
              <TicketCard
                key={cardKey(entry.ticket)}
                ticket={entry.ticket}
                frontier={container !== null && onFrontier(entry)}
                blocked={isBlocked(entry)}
                onPlan={onPlan}
                onMessage={onMessage}
              />
            ) : (
              <WayfinderRow key={entry.child.number} repo={repo} container={container!} entry={entry} onPlan={onPlan} />
            ),
          )}
        </ul>
      )}
    </section>
  );
}

/** A map's or spec's issue on GitHub, with its kind, its open Planning session and how many of its children are closed. */
function GroupHeader({ container }: { container: BoardContainer }) {
  return (
    <h3 className="flex flex-wrap items-center gap-2 text-sm">
      <IssueLink number={container.number} title={container.title} url={container.url} />
      <Badge>{container.kind}</Badge>
      <SessionChip session={container.session} />
      <span className="muted text-xs font-normal">{container.closed} closed</span>
    </h3>
  );
}

/** A Wayfinder ticket: not a Ticket, so no stage meter. A map's can be Grilled once nothing blocks it. */
function WayfinderRow({
  repo,
  container,
  entry,
  onPlan,
}: {
  repo: string;
  container: BoardContainer;
  entry: Extract<GroupEntry, { kind: 'row' }>;
  onPlan: Plan;
}) {
  const { child } = entry;
  const blocked = isBlocked(entry);
  return (
    <li
      data-child={child.number}
      data-frontier={onFrontier(entry) || undefined}
      className={cn('card-row flex flex-wrap items-center gap-2 text-sm', blocked && 'opacity-60')}
    >
      <TicketLink repo={repo} issue={child.number} title={child.title} />
      <SessionChip session={child.session} />
      {blocked && <BlockedBy blockers={child.blockers} />}
      {container.kind === 'map' && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={`Grill #${child.number}`}
          disabled={blocked || child.session !== null}
          onClick={() => onPlan({ button: 'grill', map: container.number, issue: child.number })}
        >
          Grill
        </Button>
      )}
    </li>
  );
}

/** Which open issues a child waits on; just "blocked" when GitHub gave too many to list. */
function BlockedBy({ blockers }: { blockers: BoardChild['blockers'] }) {
  return <span className="danger text-xs">{blockedReason(blockers)}</span>;
}

/** One Ticket's card: its stage's button and forms, and what that stage has to say. */
function TicketCard({
  ticket,
  frontier,
  blocked,
  onPlan,
  onMessage,
}: {
  ticket: BoardCard;
  frontier: boolean;
  blocked: boolean;
  onPlan: Plan;
  onMessage: (message: string | null) => void;
}) {
  const { button, panel } = useTicketStageActions(ticket, { onPlan, onMessage });
  const { stage, attempt, review, pr, elapsedMs } = ticket;
  const reviewing = stage === 'in-review' && review?.open === true ? review : null;
  /** The ended Attempt of a Ticket In review, while no Review is in flight. */
  const waiting = stage === 'in-review' && reviewing === null ? attempt : null;
  const prUnknown = waiting?.endReason === 'done' && (pr?.state ?? null) === null;
  const refused = stage === 'implementing' ? (attempt?.escalation?.refused ?? null) : null;
  const reason = stage === 'implementing' ? (attempt?.review.reason ?? null) : (waiting?.review.reason ?? null);
  return (
    <CardFrame
      ticket={ticket}
      frontier={frontier}
      blocked={blocked}
      actions={button}
      body={
        <>
          {stage === 'ready' && <ScoreLine ticket={ticket} className="flex flex-wrap gap-x-3 gap-y-1 text-xs" />}
          {stage === 'planning' && blocked && <BlockedBy blockers={ticket.blockers} />}
          {stage === 'implementing' && attempt !== null && <AttemptLine attempt={attempt} elapsedMs={elapsedMs} />}
          {reviewing !== null && (
            <p className="text-xs">
              Review in flight on {reviewing.tier}
              {elapsedMs !== null && ` for ${duration(elapsedMs)}`}
            </p>
          )}
        </>
      }
      chips={
        <>
          {stage === 'planning' && needsInfo(ticket.labels) && <Badge>needs info</Badge>}
          {prUnknown && <Badge>PR unknown</Badge>}
        </>
      }
      footer={
        <>
          {refused !== null && <p className="muted text-xs">{refused}</p>}
          {reason !== null && <p className="muted text-xs">{reason}</p>}
          {panel}
        </>
      }
    />
  );
}

function Notice({ children }: { children: ReactNode }) {
  return <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm">{children}</p>;
}

/** What the board says about the issue the New idea page just made. */
function CreatedNotice({ repo, created }: { repo: string; created: PageIdeaResult }) {
  const { number, failed } = created;
  return (
    <>
      Created{' '}
      <Link to="/projects/$owner/$repo/tickets/$number" params={{ ...repoParams(repo), number: String(number) }}>
        #{number}
      </Link>
      {failed.length > 0 && `, ${failed.length} ${failed.length === 1 ? 'attachment' : 'attachments'} failed: ${failed.join(', ')}`}
    </>
  );
}

/** The board's own actions: write up a New idea, triage the queue, or sweep. */
function BoardToolbar({
  repo,
  asOf,
  onPlan,
}: {
  repo: string;
  asOf: string | null;
  onPlan: Plan;
}) {
  const navigate = useNavigate();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        size="sm"
        aria-label="New idea"
        onClick={() => void navigate({ to: '/projects/$owner/$repo/tickets/new', params: repoParams(repo) })}
      >
        New idea
      </Button>
      <Button type="button" variant="outline" size="sm" aria-label="Triage queue" onClick={() => onPlan({ button: 'triage' })}>
        Triage queue
      </Button>
      <RefreshBar repo={repo} asOf={asOf} />
    </div>
  );
}

/** Sweeps the Project on request, and says when its work was last observed. */
function RefreshBar({ repo, asOf }: { repo: string; asOf: string | null }) {
  const queryClient = useQueryClient();
  const invalidateAttempts = useInvalidateAttempts();
  const refresh = useMutation({
    mutationFn: refreshBoard,
    onSuccess: async (board) => {
      const { queryKey } = boardQuery(board.repo);
      // A read still on its way was asked for before the sweep, so it must not land after it.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, board);
      invalidateAttempts();
      void queryClient.invalidateQueries({ queryKey: [...ISSUE_CONTENT_KEY, board.repo] });
    },
  });
  const now = useNow(asOf === null ? 0 : 30_000);
  return (
    <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label="Refresh"
        title="Refresh"
        aria-busy={refresh.isPending}
        disabled={refresh.isPending}
        onClick={() => refresh.mutate({ repo })}
        className="w-8 px-0"
      >
        <RefreshIcon className={refresh.isPending ? 'animate-spin' : undefined} />
      </Button>
      <span className="muted text-xs" title={asOf === null ? undefined : new Date(asOf).toLocaleString()}>
        {asOf === null ? (
          'Not collected yet'
        ) : (
          <>
            Updated <time dateTime={asOf}>{relativeTime(asOf, now)}</time>
          </>
        )}
      </span>
      {refresh.error && <span className="danger text-xs">{refresh.error.message}</span>}
    </div>
  );
}

/** Re-renders for a relative stamp without asking the page to poll anything. */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (intervalMs === 0) return;
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** The circular arrows of a refresh action, so the toolbar needs no word for it. */
export function RefreshIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M3 12a9 9 0 0 1 15.5-6.2L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" />
      <path d="M3 21v-5h5" />
    </svg>
  );
}

/** The six stages with their counts; one stage narrows the list, and All brings it back. */
function StageRail({
  tickets,
  selected,
  onSelect,
}: {
  tickets: BoardCard[];
  selected: BoardTicket['stage'] | null;
  onSelect: (stage: BoardTicket['stage'] | null) => void;
}) {
  // A Wayfinder ticket is never counted: it is not a Ticket, whatever its card says.
  const counted = tickets.filter(countsAsTicket);
  const count = (stage: BoardTicket['stage']) => counted.filter((ticket) => ticket.stage === stage).length;
  return (
    <div role="group" aria-label="Ticket stages" className="flex flex-wrap gap-1 rounded-md border border-border bg-card p-1">
      <RailButton label="All" count={counted.length - count('merged')} selected={selected === null} onClick={() => onSelect(null)} />
      {TICKET_STAGES.map((stage) => (
        <RailButton
          key={stage}
          label={STAGE_LABELS[stage]}
          stage={stage}
          count={count(stage)}
          selected={selected === stage}
          onClick={() => onSelect(selected === stage ? null : stage)}
        />
      ))}
    </div>
  );
}

function RailButton({
  label,
  stage,
  count,
  selected,
  onClick,
}: {
  label: string;
  stage?: BoardTicket['stage'];
  count: number;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className="inline-flex items-center gap-1.5 rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground aria-pressed:bg-muted aria-pressed:text-foreground"
    >
      {stage !== undefined && <span aria-hidden="true" className={cn('size-2 rounded-full', STAGE_BG[stage])} />}
      {label}
      <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] tabular-nums">{count}</span>
    </button>
  );
}

/** A card's frame: its title and actions, its stage meter with the stage's own line, its chips and form. */
function CardFrame({
  ticket,
  frontier,
  blocked,
  actions,
  body,
  chips,
  footer,
}: {
  ticket: BoardTicket;
  frontier: boolean;
  blocked: boolean;
  actions?: ReactNode;
  body?: ReactNode;
  chips?: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <li
      data-issue={ticket.issue}
      data-ticket-stage={ticket.stage}
      data-frontier={frontier || undefined}
      className={cn('card-row space-y-1.5 border-l-2 py-2 text-sm', STAGE_EDGE[ticket.stage], blocked && 'opacity-60')}
    >
      <div className="flex items-start gap-1">
        <TicketLink repo={ticket.repo} issue={ticket.issue} title={ticket.title} />
        {actions}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <StageMeter stage={ticket.stage} />
        {body}
        <PrLine pr={ticket.prLink} mergedAt={ticket.stage === 'merged' ? ticket.enteredAt : null} />
      </div>
      <Chips>
        <ReadinessChip readiness={ticket.prReadiness} />
        {ticket.finished && <FinishedChip />}
        {(ticket.attempt?.interrupted === true || ticket.review?.interrupted === true) && <InterruptedChip />}
        <TicketChips ticket={ticket} />
        {chips}
        <WorktreeKept ticket={ticket} />
      </Chips>
      {footer}
    </li>
  );
}

function AttemptLine({ attempt, elapsedMs }: { attempt: AttemptRow; elapsedMs: number | null }) {
  return (
    <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
      <span>{attempt.tier ?? 'Off-Ladder'}</span>
      <span className="muted break-all">{routeName(attempt.route)}</span>
      {elapsedMs !== null && <span>in flight {duration(elapsedMs)}</span>}
    </p>
  );
}

/** A card's row of chips; it takes no room when there are none. */
function Chips({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-1 empty:hidden">{children}</div>;
}

/** A Ticket waiting on more information, which the stage meter cannot say by itself. */
function needsInfo(labels: string[]): boolean {
  return labels.some((label) => label.toLowerCase() === 'needs-info');
}

/** A Ticket card's title, linking to its detail page. */
function TicketLink({ repo, issue, title }: { repo: string; issue: number; title: string }) {
  return (
    <Link
      to="/projects/$owner/$repo/tickets/$number"
      params={{ ...repoParams(repo), number: String(issue) }}
      className="mr-auto min-w-0 break-words"
    >
      #{issue} {title}
    </Link>
  );
}

/** A map's or spec's issue, linking to GitHub: it is not a Ticket. */
function IssueLink({ number, title, url }: { number: number; title: string; url: string }) {
  return (
    <a href={url} target="_blank" rel="noreferrer" className="mr-auto min-w-0 break-words">
      #{number} {title}
    </a>
  );
}
