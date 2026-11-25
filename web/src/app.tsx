import { keepPreviousData, QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Link,
  Outlet,
  RouterProvider,
  createRootRoute,
  createRoute,
  createRouter,
  useLocation,
  useNavigate,
  useParams,
  type RouterHistory,
} from '@tanstack/react-router';

import {
  endAttempt,
  escalateAttempt,
  inFlightQuery,
  markAttempt,
  issuesQuery,
  launch,
  launchPlanning,
  launchReview,
  pickQuery,
  projectsQuery,
  recentQuery,
  reviewPickQuery,
  type AttemptRow,
  type Blame,
  type BuildKind,
  type EndReason,
  type Harness,
  type IssueSummary,
  type PageEndReason,
  type PageLaunchResult,
  type PagePlanningRequest,
  type PagePlanningResult,
  type PageReviewResult,
  type ReadyTicket,
  type RouteChoice,
  type Size,
  type WayfinderMap,
} from './api.ts';
import { DEFAULT_WINDOW_DAYS as DEFAULT_DAYS } from '../../src/report-format.ts';
import { Button } from './components/ui/button.tsx';
import { Input } from './components/ui/input.tsx';
import { NativeSelect } from './components/ui/native-select.tsx';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './components/ui/table.tsx';
import { cn } from './lib/utils.ts';
import { ReportView } from './report.tsx';

const KIND_LABELS: Record<BuildKind, string> = { implement: 'Implement', diagnose: 'Diagnose' };
const OFF_LADDER = 'off-ladder';

const rootRoute = createRootRoute({ component: Layout });

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: () => <p className="muted">Pick a project.</p>,
});

const projectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/projects/$owner/$repo',
  component: ProjectIssues,
});

interface ReportSearch {
  days?: number;
  tier?: string;
}

const reportRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/report',
  validateSearch: (search: Record<string, unknown>): ReportSearch => {
    const days = Number(search['days']);
    return {
      ...(Number.isFinite(days) && days > 0 && days !== DEFAULT_DAYS ? { days } : {}),
      ...(typeof search['tier'] === 'string' && search['tier'] !== '' ? { tier: search['tier'] } : {}),
    };
  },
  component: Report,
});

function Report() {
  const { days, tier } = reportRoute.useSearch();
  const navigate = useNavigate({ from: '/report' });
  return (
    <ReportView
      days={days ?? DEFAULT_DAYS}
      tier={tier ?? null}
      onDays={(next) => void navigate({ search: (prev) => ({ ...prev, days: next === DEFAULT_DAYS ? undefined : next }) })}
      onTier={(next) => void navigate({ search: (prev) => ({ ...prev, tier: next ?? undefined }) })}
    />
  );
}

const routeTree = rootRoute.addChildren([indexRoute, projectRoute, reportRoute]);

export function createAppRouter(history?: RouterHistory) {
  return createRouter({ routeTree, ...(history === undefined ? {} : { history }) });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}

export function App({ router, queryClient }: { router: ReturnType<typeof createAppRouter>; queryClient: QueryClient }) {
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}

function Layout() {
  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border pb-3">
        <h1 className="text-lg font-semibold tracking-tight">cph</h1>
        <ProjectPicker />
        <Link to="/report" className="ml-auto text-sm font-medium">
          Report
        </Link>
      </header>
      <Attempts />
      <Outlet />
    </div>
  );
}

function ProjectPicker() {
  const navigate = useNavigate();
  const params = useParams({ strict: false });
  const current = params.owner !== undefined && params.repo !== undefined ? `${params.owner}/${params.repo}` : '';
  const { data, error } = useQuery(projectsQuery);

  if (error) return <span className="blocked text-sm">{error.message}</span>;
  return (
    <NativeSelect
      aria-label="Project"
      value={current}
      onChange={(event) => {
        const [owner, repo] = event.target.value.split('/');
        if (owner !== undefined && repo !== undefined) {
          void navigate({ to: '/projects/$owner/$repo', params: { owner, repo } });
        }
      }}
    >
      <option value="" disabled>
        {data === undefined ? 'Loading projects…' : 'Project…'}
      </option>
      {data?.projects.map((project) => (
        <option key={project.id} value={project.repo}>
          {project.name}
        </option>
      ))}
    </NativeSelect>
  );
}

/**
 * In-flight and recently ended Attempts. In-flight ones can be ended (done, escalate, abandon);
 * any can be corrected through the mark form, which is open already on a closed-tab Attempt.
 */
function Attempts() {
  const inFlight = useQuery(inFlightQuery);
  const recent = useQuery(recentQuery);
  const [message, setMessage] = useState<string | null>(null);

  const error = inFlight.error ?? recent.error;
  if (error) return <p className="blocked">{error.message}</p>;
  const rows = (attempts: AttemptRow[]) =>
    attempts.map((attempt) => <AttemptItem key={attempt.id} attempt={attempt} onMessage={setMessage} />);
  return (
    <div className="space-y-4">
      {message !== null && <p className="text-sm">{message}</p>}
      {inFlight.data !== undefined && inFlight.data.attempts.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">In flight</h2>
          <ul className="space-y-1.5">{rows(inFlight.data.attempts)}</ul>
        </section>
      )}
      {recent.data !== undefined && recent.data.attempts.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Recent</h2>
          <ul className="space-y-1.5">{rows(recent.data.attempts)}</ul>
        </section>
      )}
    </div>
  );
}

/** The action whose form is open under an Attempt. */
type Panel = 'review' | 'done' | 'abandon' | 'escalate' | 'mark';

/** Since when an in-flight Attempt has run, or how and when it ended; an annotation-only end has no time. */
function attemptWhen(attempt: AttemptRow): string {
  if (attempt.inFlight) return `since ${new Date(attempt.startedAt).toLocaleString()}`;
  const how = attempt.endReason ?? 'ended';
  return attempt.endedAt === null ? how : `${how} ${new Date(attempt.endedAt).toLocaleString()}`;
}

function AttemptItem({ attempt, onMessage }: { attempt: AttemptRow; onMessage: (message: string | null) => void }) {
  const [panel, setPanel] = useState<Panel | null>(attempt.needsMark ? 'mark' : null);
  const item = useRef<HTMLLIElement>(null);
  // The Report's Needs you links name an Attempt's form in the hash: `#mark-<id>` or `#review-<id>`.
  // The form opens and the hash is dropped at once, so the same link opens it again later.
  const hash = useLocation({ select: (location) => location.hash });
  const navigate = useNavigate();
  useEffect(() => {
    const linked = hash === `mark-${attempt.id}` ? 'mark' : hash === `review-${attempt.id}` ? 'review' : null;
    if (linked !== null) {
      onMessage(null);
      setPanel(linked);
      item.current?.scrollIntoView?.({ block: 'center' });
      void navigate({ to: '.', search: true, hash: '', replace: true });
    }
  }, [hash, attempt.id]);
  const open = (next: Panel) => {
    onMessage(null);
    setPanel(panel === next ? null : next);
  };
  const close = (message: string | null = null) => {
    setPanel(null);
    onMessage(message);
  };
  const { inFlight } = attempt;
  return (
    <li
      ref={item}
      data-attempt={attempt.id}
      className={cn(
        'flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-border bg-card px-2.5 py-2 text-sm',
        // Plain utilities, not a component class: Tailwind sorts each longhand after its shorthand above.
        attempt.needsMark && 'needs-mark border-l-2 border-l-warning pl-2',
      )}
    >
      <span>
        {attempt.ticket} · {attempt.kind} on {attempt.tier ?? `${attempt.route.model} ${attempt.route.effort}`}
      </span>{' '}
      <span className="muted text-xs">{attemptWhen(attempt)}</span>{' '}
      <span className="flex flex-wrap items-center gap-1">
        {inFlight && (
          <>
            <Button type="button" variant="outline" size="sm" onClick={() => open('done')}>
              Done
            </Button>{' '}
            <Button type="button" variant="outline" size="sm" onClick={() => open('escalate')}>
              Escalate
            </Button>{' '}
            <Button type="button" variant="outline" size="sm" onClick={() => open('abandon')}>
              Abandon
            </Button>{' '}
          </>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!attempt.review.available}
          title={attempt.review.reason ?? undefined}
          onClick={() => open('review')}
        >
          Review
        </Button>{' '}
        <Button type="button" variant="ghost" size="sm" onClick={() => open('mark')}>
          Mark
        </Button>
      </span>
      {attempt.review.reason !== null && <span className="muted w-full text-xs"> {attempt.review.reason}</span>}
      {panel === 'review' && (
        <ReviewView attempt={attempt} onCancel={() => close()} onLaunched={(result) => close(`Review of ${result.attempt} on ${result.tier}. Opening in Orca…`)} />
      )}
      {(panel === 'done' || panel === 'abandon') && <EndView key={panel} attempt={attempt} reason={panel === 'done' ? 'done' : 'abandoned'} onCancel={() => close()} onEnded={() => close()} />}
      {panel === 'escalate' && (
        <EscalateView attempt={attempt} onCancel={() => close()} onEscalated={(toTier) => close(`Escalated to ${toTier}. Opening in Orca…`)} />
      )}
      {panel === 'mark' && <MarkView attempt={attempt} onCancel={() => close()} onMarked={() => close()} />}
    </li>
  );
}

function useInvalidateAttempts() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ['in-flight'] });
    void queryClient.invalidateQueries({ queryKey: ['recent'] });
    void queryClient.invalidateQueries({ queryKey: ['report'] });
  };
}

const BLAMES: Blame[] = ['route', 'spec', 'environment'];
const END_REASONS: EndReason[] = ['done', 'escalated', 'abandoned'];

function RouteAgainSelect({ value, onChange }: { value: boolean | null; onChange: (value: boolean | null) => void }) {
  return (
    <NativeSelect aria-label="Route again" value={value === null ? '' : value ? 'yes' : 'no'} onChange={(event) => onChange(event.target.value === '' ? null : event.target.value === 'yes')}>
      <option value="">Route again?</option>
      <option value="yes">route again: yes</option>
      <option value="no">route again: no</option>
    </NativeSelect>
  );
}

function BlameSelect({ value, onChange }: { value: Blame | null; onChange: (value: Blame | null) => void }) {
  return (
    <NativeSelect aria-label="Blame" value={value ?? ''} onChange={(event) => onChange((event.target.value || null) as Blame | null)}>
      <option value="">Blame?</option>
      {BLAMES.map((blame) => (
        <option key={blame} value={blame}>
          {blame}
        </option>
      ))}
    </NativeSelect>
  );
}

/** Done or abandon, with the optional "route again?" and Blame the end menu asks. */
function EndView({ attempt, reason, onCancel, onEnded }: { attempt: AttemptRow; reason: PageEndReason; onCancel: () => void; onEnded: () => void }) {
  const invalidate = useInvalidateAttempts();
  const [routeAgain, setRouteAgain] = useState<boolean | null>(null);
  const [blame, setBlame] = useState<Blame | null>(null);
  const end = useMutation({
    mutationFn: endAttempt,
    onSuccess: () => {
      invalidate();
      onEnded();
    },
  });
  return (
    <form
      className="launch w-full"
      onSubmit={(event) => {
        event.preventDefault();
        end.mutate({ attempt: attempt.id, reason, routeAgain, blame });
      }}
    >
      <RouteAgainSelect value={routeAgain} onChange={setRouteAgain} />
      <BlameSelect value={blame} onChange={setBlame} />
      <Button type="submit" size="sm" aria-label={`End as ${reason}`} disabled={end.isPending}>
        {reason === 'done' ? 'Done' : 'Abandon'}
      </Button>
      <Button type="button" variant="link" size="sm" onClick={onCancel}>
        Cancel
      </Button>
      {end.error && <span className="blocked text-xs">{end.error.message}</span>}
    </form>
  );
}

/** Escalate to the next rung or a chosen higher Tier, with an optional note; the refusal if there is none. */
function EscalateView({ attempt, onCancel, onEscalated }: { attempt: AttemptRow; onCancel: () => void; onEscalated: (toTier: string) => void }) {
  const invalidate = useInvalidateAttempts();
  const tiers = attempt.escalation?.tiers ?? [];
  const [to, setTo] = useState(tiers[0] ?? '');
  const [note, setNote] = useState('');
  const escalate = useMutation({
    mutationFn: escalateAttempt,
    onSuccess: (result) => {
      invalidate();
      onEscalated(result.toTier);
    },
  });
  const refused = attempt.escalation?.refused ?? (tiers.length === 0 ? 'there is no higher Tier to escalate to' : null);
  if (refused !== null) {
    return (
      <p className="launch w-full">
        <span className="blocked text-xs">{refused}</span>
        <Button type="button" variant="link" size="sm" onClick={onCancel}>
          Close
        </Button>
      </p>
    );
  }
  return (
    <form
      className="launch w-full"
      onSubmit={(event) => {
        event.preventDefault();
        escalate.mutate({ attempt: attempt.id, to: to === tiers[0] ? null : to, note: note.trim() === '' ? null : note });
      }}
    >
      <NativeSelect aria-label="Escalate to" value={to} onChange={(event) => setTo(event.target.value)}>
        {tiers.map((tier) => (
          <option key={tier} value={tier}>
            {tier}
          </option>
        ))}
      </NativeSelect>
      <Input aria-label="Note for the next Attempt" placeholder="Note (optional)" value={note} onChange={(event) => setNote(event.target.value)} />
      <Button type="submit" size="sm" aria-label="Escalate now" disabled={escalate.isPending}>
        {escalate.isPending ? 'Launching…' : 'Escalate'}
      </Button>
      <Button type="button" variant="link" size="sm" onClick={onCancel}>
        Cancel
      </Button>
      {escalate.error && <span className="blocked text-xs">{escalate.error.message}</span>}
    </form>
  );
}

/** Corrects an Attempt's end. Starts from what is recorded and sends only the fields changed. */
function MarkView({ attempt, onCancel, onMarked }: { attempt: AttemptRow; onCancel: () => void; onMarked: () => void }) {
  const invalidate = useInvalidateAttempts();
  const [endReason, setEndReason] = useState<EndReason | null>(attempt.endReason);
  const [routeAgain, setRouteAgain] = useState<boolean | null>(attempt.routeAgain);
  const [blame, setBlame] = useState<Blame | null>(attempt.blame);
  const [note, setNote] = useState(attempt.note ?? '');
  const mark = useMutation({
    mutationFn: markAttempt,
    onSuccess: () => {
      invalidate();
      onMarked();
    },
  });
  const changes = {
    ...(endReason !== attempt.endReason && endReason !== null ? { endReason } : {}),
    ...(routeAgain !== attempt.routeAgain && routeAgain !== null ? { routeAgain } : {}),
    ...(blame !== attempt.blame && blame !== null ? { blame } : {}),
    ...(note.trim() !== (attempt.note ?? '') && note.trim() !== '' ? { note: note.trim() } : {}),
  };
  return (
    <form
      className="launch w-full"
      onSubmit={(event) => {
        event.preventDefault();
        mark.mutate({ attempt: attempt.id, ...changes });
      }}
    >
      <NativeSelect aria-label="End reason" value={endReason ?? ''} onChange={(event) => setEndReason((event.target.value || null) as EndReason | null)}>
        <option value="">End reason?</option>
        {END_REASONS.map((reason) => (
          <option key={reason} value={reason}>
            {reason}
          </option>
        ))}
      </NativeSelect>
      <RouteAgainSelect value={routeAgain} onChange={setRouteAgain} />
      <BlameSelect value={blame} onChange={setBlame} />
      <Input aria-label="Note" placeholder="Note" value={note} onChange={(event) => setNote(event.target.value)} />
      <Button type="submit" size="sm" aria-label="Save mark" disabled={mark.isPending || Object.keys(changes).length === 0}>
        Save
      </Button>
      <Button type="button" variant="link" size="sm" onClick={onCancel}>
        Cancel
      </Button>
      {mark.error && <span className="blocked text-xs">{mark.error.message}</span>}
    </form>
  );
}

/** Before a Review launch: shows the Router's Review pick and takes an Override Tier. */
function ReviewView({
  attempt,
  onCancel,
  onLaunched,
}: {
  attempt: AttemptRow;
  onCancel: () => void;
  onLaunched: (result: PageReviewResult) => void;
}) {
  const queryClient = useQueryClient();
  const [overrideTier, setOverrideTier] = useState<string | null>(null);
  const { data, error } = useQuery(reviewPickQuery(attempt.id));
  const start = useMutation({
    mutationFn: launchReview,
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['recent'] });
      onLaunched(result);
    },
  });

  if (error) return <p className="blocked">{error.message}</p>;
  if (data === undefined) return <p className="muted">Asking the Router…</p>;

  const selected = overrideTier ?? data.pick.name;
  return (
    <form
      className="launch w-full"
      onSubmit={(event) => {
        event.preventDefault();
        start.mutate({ attempt: attempt.id, tier: selected === data.pick.name ? null : selected });
      }}
    >
      <strong>Review {attempt.issue === null ? attempt.ticket : `#${attempt.issue}`}</strong>
      <span>
        Router picks {data.pick.name}
        {data.score.unscored && <span className="muted"> (unscored)</span>}
      </span>
      <NativeSelect aria-label="Review Tier" value={selected} onChange={(event) => setOverrideTier(event.target.value === data.pick.name ? null : event.target.value)}>
        {data.ladder.map((tier) => (
          <option key={tier.name} value={tier.name}>
            {tier.name}
          </option>
        ))}
      </NativeSelect>
      <Button type="submit" size="sm" aria-label="Launch Review" disabled={start.isPending}>
        {start.isPending ? 'Launching…' : 'Launch'}
      </Button>
      <Button type="button" variant="link" size="sm" onClick={onCancel}>
        Cancel
      </Button>
      {start.error && <span className="blocked text-xs">{start.error.message}</span>}
    </form>
  );
}

function ProjectIssues() {
  const { owner, repo } = projectRoute.useParams();
  const slug = `${owner}/${repo}`;
  const { data, error, isPending } = useQuery(issuesQuery(slug));
  const [launchView, setLaunchView] = useState<{ issue: number; kind: BuildKind } | null>(null);
  const [launched, setLaunched] = useState<PageLaunchResult | null>(null);
  const [planned, setPlanned] = useState<PagePlanningResult | null>(null);
  const planning = useMutation({
    mutationFn: launchPlanning,
    onMutate: () => {
      setLaunched(null);
      setPlanned(null);
    },
    onSuccess: setPlanned,
  });
  const plan = (request: Omit<PagePlanningRequest, 'repo'>) => planning.mutate({ ...request, repo: slug });

  if (error) return <p className="blocked">{error.message}</p>;
  if (isPending) return <p className="muted">Loading issues…</p>;
  return (
    <div className="space-y-6">
      <p className="flex flex-wrap items-center gap-2">
        <Button type="button" aria-label="New idea" onClick={() => plan({ button: 'new-idea' })}>
          New idea
        </Button>{' '}
        <Button type="button" variant="outline" aria-label="Triage queue" onClick={() => plan({ button: 'triage' })}>
          Triage queue
        </Button>
        {planning.error && <span className="blocked text-sm"> {planning.error.message}</span>}
      </p>
      {launched !== null && (
        <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm">
          {KIND_LABELS[launched.kind]} {launched.key} on {launched.tier ?? routeName(launched.route)}. Opening in Orca…
        </p>
      )}
      {planned !== null && (
        <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm">
          {planned.prompt} on the Planning Route. Opening in Orca…
        </p>
      )}
      <section className="space-y-2">
        <h2 className="text-base font-semibold">Ready to build</h2>
        {data.ready.length === 0 ? (
          <p className="muted">Nothing ready.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Issue</TableHead>
                <TableHead>Score</TableHead>
                <TableHead>Starting Tier</TableHead>
                <TableHead>Blockers</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.ready.map((issue) => (
                <ReadyRow
                  key={issue.number}
                  issue={issue}
                  onStart={(kind) => {
                    setLaunched(null);
                    setLaunchView({ issue: issue.number, kind });
                  }}
                >
                  {launchView?.issue === issue.number && (
                    <LaunchView
                      key={launchView.kind}
                      repo={slug}
                      issue={issue.number}
                      kind={launchView.kind}
                      onCancel={() => setLaunchView(null)}
                      onLaunched={(result) => {
                        setLaunchView(null);
                        setLaunched(result);
                      }}
                    />
                  )}
                </ReadyRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>
      <IssueSection
        title="Needs triage"
        issues={data.triage}
        action={(issue) => (
          <Button type="button" variant="outline" size="sm" aria-label={`Triage #${issue.number}`} onClick={() => plan({ button: 'triage', issue: issue.number })}>
            Triage
          </Button>
        )}
      />
      <MapsSection maps={data.maps} onGrill={(map, ticket) => plan({ button: 'grill', map, issue: ticket })} />
    </div>
  );
}

function ReadyRow({
  issue,
  onStart,
  children,
}: {
  issue: ReadyTicket;
  onStart: (kind: BuildKind) => void;
  children: ReactNode;
}) {
  const { score, startingTier, blockers } = issue;
  return (
    <>
      <TableRow data-issue={issue.number}>
        <TableCell>
          <IssueLink issue={issue} />
        </TableCell>
        <TableCell>
          {score.unscored ? (
            <span className="muted">unscored</span>
          ) : (
            `${score.size} · ${score.verifiable ? 'verifiable' : 'not verifiable'}`
          )}
        </TableCell>
        <TableCell className="whitespace-nowrap">{startingTier.name}</TableCell>
        <TableCell>
          {blockers.allClosed ? (
            <span className="muted">clear</span>
          ) : (
            <span className="blocked">
              blocked{blockers.open.length > 0 ? ` by ${blockers.open.map((blocker) => `#${blocker.number}`).join(', ')}` : ''}
            </span>
          )}
        </TableCell>
        <TableCell className="actions">
          {issue.kinds.map((kind) => (
            <Button key={kind} type="button" variant="outline" size="sm" onClick={() => onStart(kind)}>
              {KIND_LABELS[kind]}
            </Button>
          ))}
        </TableCell>
      </TableRow>
      {children && (
        <TableRow>
          <TableCell colSpan={5} className="bg-muted/30">
            {children}
          </TableCell>
        </TableRow>
      )}
    </>
  );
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
  const queryClient = useQueryClient();
  const [size, setSize] = useState<Size | null>(null);
  const [verifiable, setVerifiable] = useState<boolean | null>(null);
  /** null follows the Router's pick as it changes. */
  const [overrideTier, setOverrideTier] = useState<string | null>(null);
  const [offLadderRoute, setOffLadderRoute] = useState<RouteChoice | null>(null);
  const { data, error } = useQuery({ ...pickQuery(repo, issue, size, verifiable), placeholderData: keepPreviousData });
  const start = useMutation({
    mutationFn: launch,
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['issues', repo] });
      void queryClient.invalidateQueries({ queryKey: ['in-flight'] });
      onLaunched(result);
    },
  });

  if (error) return <p className="blocked">{error.message}</p>;
  if (data === undefined) return <p className="muted">Asking the Router…</p>;

  const selected = overrideTier ?? data.defaultTier.name;
  const route = offLadderRoute ?? data.defaultTier.route;
  return (
    <form
      className="launch w-full"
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
      {start.error && <span className="blocked text-xs">{start.error.message}</span>}
    </form>
  );
}

function routeName(route: RouteChoice): string {
  return `${route.harness}:${route.model}:${route.effort}`;
}

function IssueSection({ title, issues, action }: { title: string; issues: IssueSummary[]; action: (issue: IssueSummary) => ReactNode }) {
  if (issues.length === 0) return null;
  return (
    <section className="space-y-2">
      <h2 className="text-base font-semibold">{title}</h2>
      <ul className="space-y-1.5">
        {issues.map((issue) => (
          <li key={issue.number} className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-sm">
            <IssueLink issue={issue} /> {action(issue)}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Each wayfinder map with its open tickets, which a Grill works one at a time. */
function MapsSection({ maps, onGrill }: { maps: WayfinderMap[]; onGrill: (map: number, ticket: number) => void }) {
  if (maps.length === 0) return null;
  return (
    <section className="space-y-2">
      <h2 className="text-base font-semibold">Wayfinder maps</h2>
      <ul className="space-y-1.5">
        {maps.map((map) => (
          <li key={map.number} className="rounded-md border border-border bg-card px-2.5 py-1.5 text-sm">
            <IssueLink issue={map} />
            {map.tickets.length > 0 && (
              <ul className="space-y-1.5">
                {map.tickets.map((ticket) => (
                  <li key={ticket.number} className="flex flex-wrap items-center gap-2">
                    <IssueLink issue={ticket} />{' '}
                    <Button type="button" variant="outline" size="sm" aria-label={`Grill #${ticket.number}`} onClick={() => onGrill(map.number, ticket.number)}>
                      Grill
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function IssueLink({ issue }: { issue: IssueSummary }) {
  return (
    <a href={issue.url} target="_blank" rel="noreferrer" className="min-w-0 break-words">
      #{issue.number} {issue.title}
    </a>
  );
}
