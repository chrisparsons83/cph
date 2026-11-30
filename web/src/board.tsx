import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';

import {
  boardQuery,
  ISSUE_CONTENT_KEY,
  launchPlanning,
  refreshBoard,
  type AttemptRow,
  type BoardContainer,
  type BoardTicket,
  type BuildKind,
  type PageIdeaResult,
  type PageLaunchResult,
  type PagePlanningRequest,
} from './api.ts';
import { AttemptPanel, reviewAction, useAttemptPanel, type Panel } from './attempt-forms.tsx';
import { Badge } from './components/ui/badge.tsx';
import { Button } from './components/ui/button.tsx';
import { duration, relativeTime, repoParams, routeName } from './display.ts';
import { WorktreeKept } from './worktree.tsx';
import { useInvalidateAfterAction, useInvalidateAttempts } from './invalidate.ts';
import { KIND_LABELS, LaunchView } from './launch-view.tsx';
import { cn } from './lib/utils.ts';
import {
  CardActions,
  NEEDS_YOU_FLAGS,
  PlanMenu,
  PrLine,
  ScoreLine,
  SessionChip,
  StageMeter,
  STAGE_BG,
  STAGE_EDGE,
  STAGE_LABELS,
  TICKET_STAGES,
  TicketChips,
  type CardAction,
} from './ticket-parts.tsx';

/** Whether any Needs-you flag decorates a Ticket. */
function flagged({ needsYou }: BoardTicket): boolean {
  return NEEDS_YOU_FLAGS.some((flag) => needsYou[flag]);
}

/** A card acting on an Attempt is keyed by it, so a new Attempt gets a fresh card. */
function attemptKey(ticket: BoardTicket): string {
  return `${ticket.issue}-${ticket.attempt?.id}`;
}

type Plan = (request: Omit<PagePlanningRequest, 'repo'>) => void;

/**
 * One Project's Tickets as a single list in workflow order, each carrying its stage meter. The
 * stage rail counts the whole flow and can narrow the list to one stage. Refresh is what sweeps
 * the Project; reading it collects nothing.
 */
export function ProjectBoard({ repo }: { repo: string }) {
  const { data, error } = useQuery(boardQuery(repo));
  const invalidate = useInvalidateAfterAction();
  const [launchView, setLaunchView] = useState<{ issue: number; kind: BuildKind } | null>(null);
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
  const shown = stage === null ? data.tickets : data.tickets.filter((ticket) => ticket.stage === stage);
  const needsYou = shown.filter(flagged).length;
  const start = (issue: number, kind: BuildKind) => {
    setNotice(null);
    setLaunchView({ issue, kind });
  };
  const launched = (result: PageLaunchResult) => {
    setLaunchView(null);
    setNotice(`${KIND_LABELS[result.kind]} ${result.key} on ${result.tier ?? routeName(result.route)}. Opening in Orca…`);
  };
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
            {stage === null ? 'All Tickets' : STAGE_LABELS[stage]} <span className="muted font-normal">{shown.length}</span>
          </h2>
          <Badge className={needsYou === 0 ? 'muted' : 'border-warning'}>{needsYou} needs you</Badge>
        </header>
        <Cards empty={stage === null ? 'No Tickets on the board.' : `No Tickets in ${STAGE_LABELS[stage].toLowerCase()}.`}>
          {shown.map((ticket) => (
            <TicketCard
              key={attemptKey(ticket)}
              ticket={ticket}
              onPlan={plan}
              launch={launchView?.issue === ticket.issue ? launchView : null}
              onStart={start}
              onCloseLaunch={() => setLaunchView(null)}
              onLaunched={launched}
              onMessage={setNotice}
            />
          ))}
        </Cards>
      </section>
    </div>
  );
}

/** One Ticket's card, chosen by the stage it has reached. */
function TicketCard({
  ticket,
  onPlan,
  launch,
  onStart,
  onCloseLaunch,
  onLaunched,
  onMessage,
}: {
  ticket: BoardTicket;
  onPlan: Plan;
  launch: { issue: number; kind: BuildKind } | null;
  onStart: (issue: number, kind: BuildKind) => void;
  onCloseLaunch: () => void;
  onLaunched: (result: PageLaunchResult) => void;
  onMessage: (message: string | null) => void;
}) {
  switch (ticket.stage) {
    case 'planning':
      return <PlanningCard ticket={ticket} onPlan={onPlan} />;
    case 'ready':
      return (
        <ReadyCard
          ticket={ticket}
          launchKind={launch?.kind ?? null}
          onStart={(kind) => onStart(ticket.issue, kind)}
          onCloseLaunch={onCloseLaunch}
          onLaunched={onLaunched}
        />
      );
    case 'implementing':
      return <ImplementingCard ticket={ticket} onMessage={onMessage} />;
    case 'in-review':
      return <InReviewCard ticket={ticket} onMessage={onMessage} />;
    case 'pr-open':
      return <PrOpenCard ticket={ticket} onMessage={onMessage} />;
    case 'merged':
      return <MergedCard ticket={ticket} onMessage={onMessage} />;
  }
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
function RefreshIcon({ className }: { className?: string }) {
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
  tickets: BoardTicket[];
  selected: BoardTicket['stage'] | null;
  onSelect: (stage: BoardTicket['stage'] | null) => void;
}) {
  const count = (stage: BoardTicket['stage']) => tickets.filter((ticket) => ticket.stage === stage).length;
  return (
    <div role="group" aria-label="Ticket stages" className="flex flex-wrap gap-1 rounded-md border border-border bg-card p-1">
      <RailButton label="All" count={tickets.length} selected={selected === null} onClick={() => onSelect(null)} />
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

function Cards({ empty, children }: { empty: string; children: ReactNode[] }) {
  return children.length === 0 ? <p className="muted text-sm">{empty}</p> : <ul className="space-y-1.5">{children}</ul>;
}

/** The page's Maps and specs: the Wayfinder maps and specs with their open sub-issues, on their own. */
export function ProjectMaps({ repo }: { repo: string }) {
  const { data, error } = useQuery(boardQuery(repo));
  const invalidate = useInvalidateAfterAction();
  const [notice, setNotice] = useState<string | null>(null);
  const planning = useMutation({
    mutationFn: launchPlanning,
    onMutate: () => setNotice(null),
    onSuccess: (result) => {
      invalidate();
      setNotice(`${result.prompt} on the Planning Route. Opening in Orca…`);
    },
  });
  const plan: Plan = (request) => planning.mutate({ ...request, repo });

  if (data === undefined) return error ? <p className="danger">{error.message}</p> : <p className="muted">Loading maps and specs…</p>;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Link to="/projects/$owner/$repo" params={repoParams(repo)} className="mr-auto text-sm">
          ← {repo}
        </Link>
        <RefreshBar repo={repo} asOf={data.asOf} />
      </div>
      <header className="space-y-1">
        <h2 className="text-lg">Maps and specs</h2>
        <p className="muted text-sm">Wayfinder maps and specs, with their open sub-issues. Grill a map ticket from here.</p>
      </header>
      {error && <p className="danger text-sm">{error.message}</p>}
      {planning.error && <p className="danger text-sm">{planning.error.message}</p>}
      {notice !== null && <Notice>{notice}</Notice>}
      <Cards empty="No open maps or specs.">
        {data.containers.map((container) => (
          <ContainerItem key={container.number} repo={repo} container={container} onPlan={plan} />
        ))}
      </Cards>
    </div>
  );
}

/** A Wayfinder map or spec with its open sub-issues, each linking to its detail page. A map's own Wayfinder tickets can each be Grilled from here. */
function ContainerItem({ repo, container, onPlan }: { repo: string; container: BoardContainer; onPlan: Plan }) {
  const grillable = container.kind === 'map';
  return (
    <li data-container={container.number} className="card-row text-sm">
      <span className="flex flex-wrap items-center gap-2">
        <IssueLink number={container.number} title={container.title} url={container.url} />
        <Badge>{container.kind}</Badge>
        <SessionChip session={container.session} />
      </span>
      {container.children.length > 0 && (
        <ul className="space-y-1.5">
          {container.children.map((child) => (
            <li key={child.number} data-child={child.number} className="flex flex-wrap items-center gap-2">
              <TicketLink repo={repo} issue={child.number} title={child.title} />
              <SessionChip session={child.session} />
              {grillable && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={`Grill #${child.number}`}
                  disabled={child.session !== null}
                  onClick={() => onPlan({ button: 'grill', map: container.number, issue: child.number })}
                >
                  Grill
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** A card's frame: its title and actions, its stage meter with the stage's own line, its chips and form. */
function CardFrame({
  ticket,
  actions,
  body,
  chips,
  footer,
}: {
  ticket: BoardTicket;
  actions?: ReactNode;
  body?: ReactNode;
  chips?: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <li data-issue={ticket.issue} data-ticket-stage={ticket.stage} className={cn('card-row space-y-1.5 border-l-2 py-2 text-sm', STAGE_EDGE[ticket.stage])}>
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
        <TicketChips ticket={ticket} />
        {chips}
      </Chips>
      {footer}
    </li>
  );
}

/** A Ticket still being shaped: its Planning session, the Plan menu and any Needs-you flags. */
function PlanningCard({ ticket, onPlan }: { ticket: BoardTicket; onPlan: Plan }) {
  return (
    <CardFrame
      ticket={ticket}
      actions={<PlanMenu issue={ticket.issue} session={ticket.session} onPlan={onPlan} />}
      chips={needsInfo(ticket.labels) && <Badge>needs info</Badge>}
    />
  );
}

function ReadyCard({
  ticket,
  launchKind,
  onStart,
  onCloseLaunch,
  onLaunched,
}: {
  ticket: BoardTicket;
  launchKind: BuildKind | null;
  onStart: (kind: BuildKind) => void;
  onCloseLaunch: () => void;
  onLaunched: (result: PageLaunchResult) => void;
}) {
  const actions: CardAction[] = ticket.kinds.map((kind) => ({ label: KIND_LABELS[kind], onSelect: () => onStart(kind) }));
  return (
    <CardFrame
      ticket={ticket}
      actions={<CardActions issue={ticket.issue} actions={actions} />}
      body={<ScoreLine ticket={ticket} className="flex flex-wrap gap-x-3 gap-y-1 text-xs" />}
      footer={
        launchKind !== null && (
          <LaunchView key={launchKind} repo={ticket.repo} issue={ticket.issue} kind={launchKind} onCancel={onCloseLaunch} onLaunched={onLaunched} />
        )
      }
    />
  );
}

interface AttemptCardProps {
  ticket: BoardTicket;
  onMessage: (message: string | null) => void;
}

/** The frame both Attempt cards share: the issue, its chips, the card's action menu and the open form. */
function AttemptCard({
  ticket,
  attempt,
  panel,
  onClose,
  body,
  chips,
  actions,
  footer,
}: {
  ticket: BoardTicket;
  attempt: AttemptRow;
  panel: Panel | null;
  onClose: (message?: string) => void;
  body?: ReactNode;
  chips?: ReactNode;
  actions: CardAction[];
  footer?: ReactNode;
}) {
  return (
    <CardFrame
      ticket={ticket}
      actions={<CardActions issue={ticket.issue} actions={actions} />}
      body={body}
      chips={chips}
      footer={
        <>
          {footer}
          <AttemptPanel attempt={attempt} panel={panel} onClose={onClose} />
        </>
      }
    />
  );
}

/** The Attempt in flight, on its Tier and Route, with the actions that end or correct it. */
function ImplementingCard({ ticket, onMessage }: AttemptCardProps) {
  const { panel, open, close } = useAttemptPanel(onMessage);
  const { attempt } = ticket;
  // Only an Attempt puts a Ticket in this stage.
  if (attempt === null) {
    return null;
  }
  const refused = attempt.escalation?.refused ?? null;
  const { reason } = attempt.review;
  return (
    <AttemptCard
      ticket={ticket}
      attempt={attempt}
      panel={panel}
      onClose={close}
      body={<AttemptLine attempt={attempt} elapsedMs={ticket.elapsedMs} />}
      actions={[
        { label: 'Done', onSelect: () => open('done') },
        { label: 'Escalate', onSelect: () => open('escalate'), disabled: refused !== null, title: refused ?? undefined },
        { label: 'Abandon', onSelect: () => open('abandon'), destructive: true },
        reviewAction(attempt.review, open),
        { label: 'Mark', onSelect: () => open('mark') },
      ]}
      footer={
        <>
          {refused !== null && <p className="muted text-xs">{refused}</p>}
          {reason !== null && <p className="muted text-xs">{reason}</p>}
        </>
      }
    />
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

/**
 * What comes next for an ended Attempt: its Review, the Review in flight, or first a mark when it
 * ended with no end reason.
 */
function InReviewCard({ ticket, onMessage }: AttemptCardProps) {
  const { panel, open, close } = useAttemptPanel(onMessage);
  const { attempt, review, pr, elapsedMs } = ticket;
  // Only an Attempt puts a Ticket in this stage.
  if (attempt === null) {
    return null;
  }
  const reviewing = review?.open === true ? review : null;
  const unmarked = attempt.endReason === null;
  const prUnknown = reviewing === null && attempt.endReason === 'done' && (pr?.state ?? null) === null;
  const { reason } = attempt.review;
  const actions: CardAction[] = [];
  if (reviewing === null) {
    actions.push(reviewAction(attempt.review, open));
  }
  if (unmarked) {
    actions.push({ label: 'Mark', onSelect: () => open('mark') });
  }
  return (
    <AttemptCard
      ticket={ticket}
      attempt={attempt}
      panel={panel}
      onClose={close}
      body={
        reviewing !== null && (
          <p className="text-xs">
            Review in flight on {reviewing.tier}
            {elapsedMs !== null && ` for ${duration(elapsedMs)}`}
          </p>
        )
      }
      chips={prUnknown && <Badge>PR unknown</Badge>}
      actions={actions}
      footer={reviewing === null && reason !== null && <p className="muted text-xs">{reason}</p>}
    />
  );
}

/** A done, reviewed Attempt whose PR is open: Mark to correct the Attempt's end. The frame links the PR. */
function PrOpenCard({ ticket, onMessage }: AttemptCardProps) {
  const { panel, open, close } = useAttemptPanel(onMessage);
  const { attempt } = ticket;
  // Only an Attempt puts a Ticket in this stage.
  if (attempt === null) {
    return null;
  }
  return (
    <AttemptCard
      ticket={ticket}
      attempt={attempt}
      panel={panel}
      onClose={close}
      actions={[{ label: 'Mark', onSelect: () => open('mark') }]}
    />
  );
}

/** A Ticket whose winning Attempt merged this week. The frame links the PR and says when it merged. */
function MergedCard({ ticket, onMessage }: AttemptCardProps) {
  const { panel, close } = useAttemptPanel(onMessage);
  const { attempt } = ticket;
  // Only an Attempt puts a Ticket in this stage.
  if (attempt === null) {
    return null;
  }
  // A Merged Ticket entered its stage when the PR merged.
  return (
    <AttemptCard
      ticket={ticket}
      attempt={attempt}
      panel={panel}
      onClose={close}
      chips={<WorktreeKept ticket={ticket} />}
      actions={[]}
    />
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

/** A container's or a container child's issue, linking to GitHub: it is not a Ticket. */
function IssueLink({ number, title, url }: { number: number; title: string; url: string }) {
  return (
    <a href={url} target="_blank" rel="noreferrer" className="mr-auto min-w-0 break-words">
      #{number} {title}
    </a>
  );
}
