import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';

import {
  boardQuery,
  launchPlanning,
  refreshBoard,
  type AttemptRow,
  type BoardContainer,
  type BoardTicket,
  type BuildKind,
  type LastOutcome,
  type PagePlanningRequest,
  type PlanningKind,
} from './api.ts';
import { AttemptPanel, useAttemptPanel, type Panel } from './attempt-forms.tsx';
import { Badge } from './components/ui/badge.tsx';
import { Button } from './components/ui/button.tsx';
import { duration, routeName } from './display.ts';
import { useInvalidateAfterAction, useInvalidateAttempts } from './invalidate.ts';
import { KIND_LABELS, LaunchView } from './launch-view.tsx';

const SESSION_LABELS: Record<PlanningKind, string> = { triage: 'triaging', grill: 'grilling' };
const OUTCOME_LABELS: Record<LastOutcome, string> = { escalated: 'escalated', abandoned: 'abandoned', 'pr-closed': 'PR closed' };

type NeedsYouFlag = keyof BoardTicket['needsYou'];
/** The Needs-you flags' chips, in card order. The flags never move a Ticket between stages. */
const NEEDS_YOU_LABELS: Record<NeedsYouFlag, string> = {
  unmarked: 'unmarked',
  graderDisagreement: 'grader disagreement',
  retroCandidate: 'retro candidate',
};
const NEEDS_YOU_FLAGS = Object.keys(NEEDS_YOU_LABELS) as NeedsYouFlag[];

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
 * One Project's Tickets by Ticket stage, Planning first. Reading it collects nothing: Refresh is
 * what sweeps the Project.
 */
export function ProjectBoard({ repo }: { repo: string }) {
  const { data, error } = useQuery(boardQuery(repo));
  const invalidate = useInvalidateAfterAction();
  const [launchView, setLaunchView] = useState<{ issue: number; kind: BuildKind } | null>(null);
  /** What the last action started, until the next one. */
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

  if (data === undefined) return error ? <p className="danger">{error.message}</p> : <p className="muted">Loading the board…</p>;
  const inStage = (stage: BoardTicket['stage']) => data.tickets.filter((ticket) => ticket.stage === stage);
  return (
    <div className="space-y-4">
      <RefreshBar repo={repo} asOf={data.asOf} />
      {error && <p className="danger text-sm">{error.message}</p>}
      {planning.error && <p className="danger text-sm">{planning.error.message}</p>}
      {notice !== null && <Notice>{notice}</Notice>}
      <div className="space-y-6">
        <PlanningStage tickets={inStage('planning')} containers={data.containers} onPlan={plan} />
        <Stage stage="ready" title="Ready" tickets={inStage('ready')}>
          <Cards empty="Nothing ready.">
            {inStage('ready').map((ticket) => (
              <ReadyCard
                key={ticket.issue}
                ticket={ticket}
                onStart={(kind) => {
                  setNotice(null);
                  setLaunchView({ issue: ticket.issue, kind });
                }}
              >
                {launchView?.issue === ticket.issue && (
                  <LaunchView
                    key={launchView.kind}
                    repo={repo}
                    issue={ticket.issue}
                    kind={launchView.kind}
                    onCancel={() => setLaunchView(null)}
                    onLaunched={(result) => {
                      setLaunchView(null);
                      setNotice(`${KIND_LABELS[result.kind]} ${result.key} on ${result.tier ?? routeName(result.route)}. Opening in Orca…`);
                    }}
                  />
                )}
              </ReadyCard>
            ))}
          </Cards>
        </Stage>
        <Stage stage="implementing" title="Implementing" tickets={inStage('implementing')}>
          <Cards empty="Nothing in flight.">
            {inStage('implementing').map((ticket) => (
              <ImplementingCard key={attemptKey(ticket)} ticket={ticket} onMessage={setNotice} />
            ))}
          </Cards>
        </Stage>
        <Stage stage="in-review" title="In review" tickets={inStage('in-review')}>
          <Cards empty="Nothing in review.">
            {inStage('in-review').map((ticket) => (
              <InReviewCard key={attemptKey(ticket)} ticket={ticket} onMessage={setNotice} />
            ))}
          </Cards>
        </Stage>
        <Stage stage="pr-open" title="PR open" tickets={inStage('pr-open')}>
          <Cards empty="No PR open.">
            {inStage('pr-open').map((ticket) => (
              <PrOpenCard key={attemptKey(ticket)} ticket={ticket} onMessage={setNotice} />
            ))}
          </Cards>
        </Stage>
        <Stage stage="merged" title="Merged" tickets={inStage('merged')}>
          <Cards empty="Nothing merged this week.">
            {inStage('merged').map((ticket) => (
              <MergedCard key={attemptKey(ticket)} ticket={ticket} onMessage={setNotice} />
            ))}
          </Cards>
        </Stage>
      </div>
    </div>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm">{children}</p>;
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
    },
  });
  return (
    <p className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" aria-label="Refresh" disabled={refresh.isPending} onClick={() => refresh.mutate({ repo })}>
        {refresh.isPending ? 'Refreshing…' : 'Refresh'}
      </Button>
      <span className="muted text-xs">{asOf === null ? 'Not collected yet' : `Updated ${new Date(asOf).toLocaleString()}`}</span>
      {refresh.error && <span className="danger text-xs">{refresh.error.message}</span>}
    </p>
  );
}

function Stage({
  stage,
  title,
  tickets,
  actions,
  children,
}: {
  stage: BoardTicket['stage'];
  title: string;
  tickets: BoardTicket[];
  actions?: ReactNode;
  children: ReactNode;
}) {
  const needsYou = tickets.filter(flagged).length;
  return (
    <section data-stage={stage} aria-label={title} className="space-y-2">
      <header className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto">
          {title} <span className="muted font-normal">{tickets.length}</span>
        </h2>
        <Badge className={needsYou === 0 ? 'muted' : 'border-warning'}>{needsYou} needs you</Badge>
        {actions}
      </header>
      {children}
    </section>
  );
}

function Cards({ empty, children }: { empty: string; children: ReactNode[] }) {
  return children.length === 0 ? <p className="muted text-sm">{empty}</p> : <ul className="space-y-1.5">{children}</ul>;
}

/** Everything not yet ready for Build: the cards waiting on triage, then the Maps and specs. */
function PlanningStage({ tickets, containers, onPlan }: { tickets: BoardTicket[]; containers: BoardContainer[]; onPlan: Plan }) {
  return (
    <Stage
      stage="planning"
      title="Planning"
      tickets={tickets}
      actions={
        <>
          <Button type="button" size="sm" aria-label="New idea" onClick={() => onPlan({ button: 'new-idea' })}>
            New idea
          </Button>
          <Button type="button" variant="outline" size="sm" aria-label="Triage queue" onClick={() => onPlan({ button: 'triage' })}>
            Triage queue
          </Button>
        </>
      }
    >
      <section aria-label="Needs triage" className="space-y-1.5">
        <h3 className="text-sm">Needs triage</h3>
        <Cards empty="Nothing to triage.">
          {tickets.map((ticket) => (
            <li key={ticket.issue} data-issue={ticket.issue} className="card-row flex flex-wrap items-center gap-2 text-sm">
              <TicketLink repo={ticket.repo} issue={ticket.issue} title={ticket.title} />
              <Chips>
                {triageRoles(ticket.labels).map((role) => (
                  <Badge key={role}>{role}</Badge>
                ))}
                <TicketChips ticket={ticket} />
              </Chips>
              <Button type="button" variant="outline" size="sm" aria-label={`Triage #${ticket.issue}`} onClick={() => onPlan({ button: 'triage', issue: ticket.issue })}>
                Triage
              </Button>
            </li>
          ))}
        </Cards>
      </section>
      <section aria-label="Maps and specs" className="space-y-1.5">
        <h3 className="text-sm">Maps and specs</h3>
        <Cards empty="No open maps or specs.">
          {containers.map((container) => (
            <ContainerItem key={container.number} container={container} onPlan={onPlan} />
          ))}
        </Cards>
      </section>
    </Stage>
  );
}

/** A Wayfinder map or spec with its open sub-issues. A map's own Wayfinder tickets can each be Grilled from here. */
function ContainerItem({ container, onPlan }: { container: BoardContainer; onPlan: Plan }) {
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
              <IssueLink number={child.number} title={child.title} url={child.url} />
              <SessionChip session={child.session} />
              {grillable && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={`Grill #${child.number}`}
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

function ReadyCard({ ticket, onStart, children }: { ticket: BoardTicket; onStart: (kind: BuildKind) => void; children: ReactNode }) {
  const { score, startingTier, blockers } = ticket;
  return (
    <li data-issue={ticket.issue} className="card-row space-y-1.5 py-2 text-sm">
      <TicketLink repo={ticket.repo} issue={ticket.issue} title={ticket.title} />
      <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
        <span>{score.unscored ? 'unscored' : `${score.size} · ${score.verifiable ? 'verifiable' : 'not verifiable'}`}</span>
        <span>Starting Tier {startingTier.name}</span>
        {blockers.allClosed ? (
          <span className="muted">no open blockers</span>
        ) : (
          <span className="danger">
            blocked{blockers.open.length > 0 ? ` by ${blockers.open.map((blocker) => `#${blocker.number}`).join(', ')}` : ''}
          </span>
        )}
      </p>
      <Chips>
        <TicketChips ticket={ticket} />
      </Chips>
      <div className="actions">
        {ticket.kinds.map((kind, index) => (
          <Button key={kind} type="button" variant={index === 0 ? 'default' : 'outline'} size="sm" onClick={() => onStart(kind)}>
            {KIND_LABELS[kind]}
          </Button>
        ))}
      </div>
      {children}
    </li>
  );
}

interface AttemptCardProps {
  ticket: BoardTicket;
  onMessage: (message: string | null) => void;
}

/** The frame both Attempt cards share: the issue, its chips, the card's buttons and the open form. */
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
  actions: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <li data-issue={ticket.issue} className="card-row space-y-1.5 py-2 text-sm">
      <TicketLink repo={ticket.repo} issue={ticket.issue} title={ticket.title} />
      {body}
      <Chips>
        <TicketChips ticket={ticket} />
        {chips}
      </Chips>
      <div className="actions empty:hidden">{actions}</div>
      {footer}
      <AttemptPanel attempt={attempt} panel={panel} onClose={onClose} />
    </li>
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
  return (
    <AttemptCard
      ticket={ticket}
      attempt={attempt}
      panel={panel}
      onClose={close}
      body={<AttemptLine attempt={attempt} elapsedMs={ticket.elapsedMs} />}
      actions={
        <>
          <Button type="button" size="sm" onClick={() => open('done')}>
            Done
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={refused !== null} title={refused ?? undefined} onClick={() => open('escalate')}>
            Escalate
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => open('abandon')}>
            Abandon
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => open('mark')}>
            Mark
          </Button>
        </>
      }
      footer={refused !== null && <p className="muted text-xs">{refused}</p>}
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
  const { available, reason } = attempt.review;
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
      chips={
        <>
          {prUnknown && <Badge>PR unknown</Badge>}
        </>
      }
      actions={
        <>
          {reviewing === null && (
            <Button type="button" variant={available ? 'default' : 'outline'} size="sm" disabled={!available} title={reason ?? undefined} onClick={() => open('review')}>
              Review
            </Button>
          )}
          {unmarked && (
            <Button type="button" variant={available ? 'ghost' : 'default'} size="sm" onClick={() => open('mark')}>
              Mark
            </Button>
          )}
        </>
      }
      footer={reviewing === null && reason !== null && <p className="muted text-xs">{reason}</p>}
    />
  );
}

/** A done, reviewed Attempt whose PR is open: the PR, and Mark to correct the Attempt's end. */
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
      body={<PrLine pr={ticket.pr} mergedAt={null} />}
      actions={
        <Button type="button" variant="ghost" size="sm" onClick={() => open('mark')}>
          Mark
        </Button>
      }
    />
  );
}

/** A Ticket whose winning Attempt merged this week: the PR and when it merged. */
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
      body={<PrLine pr={ticket.pr} mergedAt={ticket.enteredAt} />}
      actions={null}
    />
  );
}

/** The PR's link, with when it merged on a Merged card. */
export function PrLine({ pr, mergedAt }: { pr: BoardTicket['pr']; mergedAt: string | null }) {
  if (pr === null) {
    return null;
  }
  const label = pr.number === null ? 'PR' : `PR #${pr.number}`;
  return (
    <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
      {pr.url === null ? (
        <span>{label}</span>
      ) : (
        <a href={pr.url} target="_blank" rel="noreferrer">
          {label}
        </a>
      )}
      {mergedAt !== null && (
        <span>
          merged <time dateTime={mergedAt}>{new Date(mergedAt).toLocaleString()}</time>
        </span>
      )}
    </p>
  );
}

/** A card's row of chips; it takes no room when there are none. */
function Chips({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-1 empty:hidden">{children}</div>;
}

/** The open Planning session, then the Tiers and Grades that brought the Ticket here and how that ended. */
export function TicketChips({ ticket }: { ticket: Pick<BoardTicket, 'session' | 'path' | 'lastOutcome' | 'needsYou'> }) {
  return (
    <>
      <SessionChip session={ticket.session} />
      {ticket.path.map((step) => (
        <Badge key={step.attempt}>{step.grade === null ? step.rowName : `${step.rowName} ${step.grade}`}</Badge>
      ))}
      {ticket.lastOutcome !== null && <Badge className="border-warning">last: {OUTCOME_LABELS[ticket.lastOutcome]}</Badge>}
      {NEEDS_YOU_FLAGS.filter((flag) => ticket.needsYou[flag]).map((flag) => (
        <Badge key={flag} className="border-warning">
          {NEEDS_YOU_LABELS[flag]}
        </Badge>
      ))}
    </>
  );
}

function SessionChip({ session }: { session: PlanningKind | null }) {
  return session === null ? null : <Badge className="border-ring">{SESSION_LABELS[session]}</Badge>;
}

/** The triage roles a Planning card names. An issue with no role at all still needs triage. */
function triageRoles(labels: string[]): string[] {
  const names = labels.map((label) => label.toLowerCase());
  const roles = [
    ...(names.includes('needs-triage') ? ['needs triage'] : []),
    ...(names.includes('needs-info') ? ['needs info'] : []),
  ];
  const placed = names.some((name) => name === 'ready-for-agent' || name.startsWith('wayfinder:'));
  return roles.length === 0 && !placed ? ['needs triage'] : roles;
}

/** A Ticket card's title, linking to its detail page. */
function TicketLink({ repo, issue, title }: { repo: string; issue: number; title: string }) {
  const [owner = '', name = ''] = repo.split('/');
  return (
    <Link
      to="/projects/$owner/$repo/tickets/$number"
      params={{ owner, repo: name, number: String(issue) }}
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
