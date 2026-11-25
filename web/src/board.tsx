import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

import {
  boardQuery,
  launch,
  launchPlanning,
  pickQuery,
  refreshBoard,
  type BoardContainer,
  type BoardTicket,
  type BuildKind,
  type Harness,
  type LastOutcome,
  type PageLaunchResult,
  type PagePlanningRequest,
  type PagePlanningResult,
  type PlanningKind,
  type RouteChoice,
  type Size,
} from './api.ts';
import { Badge } from './components/ui/badge.tsx';
import { Button } from './components/ui/button.tsx';
import { Input } from './components/ui/input.tsx';
import { NativeSelect } from './components/ui/native-select.tsx';
import { useInvalidateAfterAction, useInvalidateAttempts } from './invalidate.ts';

const KIND_LABELS: Record<BuildKind, string> = { implement: 'Implement', diagnose: 'Diagnose' };
const SESSION_LABELS: Record<PlanningKind, string> = { triage: 'triaging', grill: 'grilling' };
const OUTCOME_LABELS: Record<LastOutcome, string> = { escalated: 'escalated', abandoned: 'abandoned', 'pr-closed': 'PR closed' };
const OFF_LADDER = 'off-ladder';

type Plan = (request: Omit<PagePlanningRequest, 'repo'>) => void;

/**
 * One Project's Tickets by Ticket stage, Planning first. Reading it collects nothing: Refresh is
 * what sweeps the Project.
 */
export function ProjectBoard({ repo }: { repo: string }) {
  const { data, error } = useQuery(boardQuery(repo));
  const invalidate = useInvalidateAfterAction();
  const [launchView, setLaunchView] = useState<{ issue: number; kind: BuildKind } | null>(null);
  const [launched, setLaunched] = useState<PageLaunchResult | null>(null);
  const [planned, setPlanned] = useState<PagePlanningResult | null>(null);
  const planning = useMutation({
    mutationFn: launchPlanning,
    onMutate: () => {
      setLaunched(null);
      setPlanned(null);
    },
    onSuccess: (result) => {
      invalidate();
      setPlanned(result);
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
      {launched !== null && (
        <Notice>
          {KIND_LABELS[launched.kind]} {launched.key} on {launched.tier ?? routeName(launched.route)}. Opening in Orca…
        </Notice>
      )}
      {planned !== null && <Notice>{planned.prompt} on the Planning Route. Opening in Orca…</Notice>}
      <div className="space-y-6">
        <PlanningStage tickets={inStage('planning')} containers={data.containers} onPlan={plan} />
        <Stage stage="ready" title="Ready" count={inStage('ready').length}>
          <Cards empty="Nothing ready.">
            {inStage('ready').map((ticket) => (
              <ReadyCard
                key={ticket.issue}
                ticket={ticket}
                onStart={(kind) => {
                  setLaunched(null);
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
                      setLaunched(result);
                    }}
                  />
                )}
              </ReadyCard>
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
  count,
  actions,
  children,
}: {
  stage: BoardTicket['stage'];
  title: string;
  count: number;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section data-stage={stage} aria-label={title} className="space-y-2">
      <header className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto">
          {title} <span className="muted font-normal">{count}</span>
        </h2>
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
      count={tickets.length}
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
              <IssueLink number={ticket.issue} title={ticket.title} url={ticket.url} />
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

/** A Wayfinder map or spec with its open sub-issues. A map's own tickets can each be Grilled from here. */
function ContainerItem({ container, onPlan }: { container: BoardContainer; onPlan: Plan }) {
  const grillable = container.labels.some((label) => label.toLowerCase() === 'wayfinder:map');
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
      <IssueLink number={ticket.issue} title={ticket.title} url={ticket.url} />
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

/** A card's row of chips; it takes no room when there are none. */
function Chips({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-1 empty:hidden">{children}</div>;
}

/** The open Planning session, then the Tiers and Grades that brought the Ticket here and how that ended. */
function TicketChips({ ticket }: { ticket: BoardTicket }) {
  return (
    <>
      <SessionChip session={ticket.session} />
      {ticket.path.map((step) => (
        <Badge key={step.attempt}>{step.grade === null ? step.rowName : `${step.rowName} ${step.grade}`}</Badge>
      ))}
      {ticket.lastOutcome !== null && <Badge className="border-warning">last: {OUTCOME_LABELS[ticket.lastOutcome]}</Badge>}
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

/**
 * Before a Build launch: asks for any missing score, shows the Router's pick and takes an
 * Override, either another Tier or an Off-Ladder Route.
 */
function LaunchView({
  repo,
  issue,
  kind,
  onCancel,
  onLaunched,
}: {
  repo: string;
  issue: number;
  kind: BuildKind;
  onCancel: () => void;
  onLaunched: (result: PageLaunchResult) => void;
}) {
  const invalidate = useInvalidateAfterAction();
  const [size, setSize] = useState<Size | null>(null);
  const [verifiable, setVerifiable] = useState<boolean | null>(null);
  /** null follows the Router's pick as it changes. */
  const [overrideTier, setOverrideTier] = useState<string | null>(null);
  const [offLadderRoute, setOffLadderRoute] = useState<RouteChoice | null>(null);
  const { data, error } = useQuery({ ...pickQuery(repo, issue, size, verifiable), placeholderData: keepPreviousData });
  const start = useMutation({
    mutationFn: launch,
    onSuccess: (result) => {
      invalidate();
      onLaunched(result);
    },
  });

  if (error) return <p className="danger">{error.message}</p>;
  if (data === undefined) return <p className="muted">Asking the Router…</p>;

  const selected = overrideTier ?? data.defaultTier.name;
  const route = offLadderRoute ?? data.defaultTier.route;
  return (
    <form
      className="panel"
      onSubmit={(event) => {
        event.preventDefault();
        start.mutate({
          repo,
          issue,
          kind,
          size,
          verifiable,
          tier: selected === OFF_LADDER || selected === data.defaultTier.name ? null : selected,
          route: selected === OFF_LADDER ? route : null,
        });
      }}
    >
      <strong>
        {KIND_LABELS[kind]} #{issue}
      </strong>
      {data.missing.size && (
        <NativeSelect aria-label="Size" value={size ?? ''} onChange={(event) => setSize((event.target.value.toUpperCase() || null) as Size | null)}>
          <option value="">Size?</option>
          <option value="s">S</option>
          <option value="m">M</option>
          <option value="l">L</option>
        </NativeSelect>
      )}
      {data.missing.verifiable && (
        <NativeSelect
          aria-label="Verifiable"
          value={verifiable === null ? '' : verifiable ? 'yes' : 'no'}
          onChange={(event) => setVerifiable(event.target.value === '' ? null : event.target.value === 'yes')}
        >
          <option value="">Verifiable?</option>
          <option value="yes">verifiable</option>
          <option value="no">not verifiable</option>
        </NativeSelect>
      )}
      <span>
        Starts on {data.defaultTier.name}
        {data.score.unscored && <span className="muted"> (unscored)</span>}
      </span>
      {data.headroom && (
        <span className={data.headroom.hint ? undefined : 'muted'}>
          {data.headroom.hint ? <strong>{data.headroom.summary}</strong> : data.headroom.summary}
        </span>
      )}
      <NativeSelect
        aria-label="Route"
        value={selected}
        onChange={(event) => {
          const value = event.target.value;
          setOverrideTier(value === data.defaultTier.name ? null : value);
          if (value === OFF_LADDER && offLadderRoute === null) setOffLadderRoute(data.defaultTier.route);
        }}
      >
        {data.ladder.map((tier) => (
          <option key={tier.name} value={tier.name}>
            {tier.name}
          </option>
        ))}
        <option value={OFF_LADDER}>Off-Ladder…</option>
      </NativeSelect>
      {selected === OFF_LADDER && (
        <>
          <NativeSelect
            aria-label="Harness"
            value={route.harness}
            onChange={(event) => {
              const harness = event.target.value as Harness;
              const efforts = data.efforts[harness];
              const effort = efforts.includes(route.effort) ? route.effort : (efforts[0] ?? route.effort);
              setOffLadderRoute({ ...route, harness, effort });
            }}
          >
            {Object.keys(data.efforts).map((harness) => (
              <option key={harness} value={harness}>
                {harness}
              </option>
            ))}
          </NativeSelect>
          <Input aria-label="Model" value={route.model} onChange={(event) => setOffLadderRoute({ ...route, model: event.target.value })} />
          <NativeSelect
            aria-label="Effort"
            value={route.effort}
            onChange={(event) => setOffLadderRoute({ ...route, effort: event.target.value as RouteChoice['effort'] })}
          >
            {data.efforts[route.harness].map((effort) => (
              <option key={effort} value={effort}>
                {effort}
              </option>
            ))}
          </NativeSelect>
        </>
      )}
      <Button type="submit" size="sm" aria-label="Launch" disabled={start.isPending}>
        {start.isPending ? 'Launching…' : 'Launch'}
      </Button>
      <Button type="button" variant="link" size="sm" onClick={onCancel}>
        Cancel
      </Button>
      {start.error && <span className="danger text-xs">{start.error.message}</span>}
    </form>
  );
}

function routeName(route: RouteChoice): string {
  return `${route.harness}:${route.model}:${route.effort}`;
}

function IssueLink({ number, title, url }: { number: number; title: string; url: string }) {
  return (
    <a href={url} target="_blank" rel="noreferrer" className="mr-auto min-w-0 break-words">
      #{number} {title}
    </a>
  );
}
