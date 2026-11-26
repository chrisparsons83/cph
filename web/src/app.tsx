import { QueryClient, QueryClientProvider, useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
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
  launchReview,
  projectsQuery,
  recentQuery,
  reviewPickQuery,
  type AttemptRow,
  type Blame,
  type EndReason,
  type PageEndReason,
  type PageReviewResult,
} from './api.ts';
import { DEFAULT_WINDOW_DAYS as DEFAULT_DAYS } from '../../src/report-format.ts';
import { Button } from './components/ui/button.tsx';
import { Input } from './components/ui/input.tsx';
import { NativeSelect } from './components/ui/native-select.tsx';
import { ProjectBoard } from './board.tsx';
import { useInvalidateAfterAction } from './invalidate.ts';
import { cn } from './lib/utils.ts';
import { ReportView } from './report.tsx';

const rootRoute = createRootRoute({ component: Layout });

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: () => <p className="muted">Pick a project.</p>,
});

const projectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/projects/$owner/$repo',
  component: Project,
});

function Project() {
  const { owner, repo } = projectRoute.useParams();
  const slug = `${owner}/${repo}`;
  // Keyed, so an open form or message never carries over to another Project's board.
  return <ProjectBoard key={slug} repo={slug} />;
}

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

  if (error) return <span className="danger text-sm">{error.message}</span>;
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

/** From this width the page has room to keep the Attempt lists open. */
const WIDE_SCREEN = '(min-width: 60rem)';

function watchScreenWidth(changed: () => void): () => void {
  const media = window.matchMedia(WIDE_SCREEN);
  media.addEventListener('change', changed);
  return () => media.removeEventListener('change', changed);
}

/**
 * In-flight and recently ended Attempts. In-flight ones can be ended (done, escalate, abandon);
 * any can be corrected through the mark form, which is open already on a closed-tab Attempt.
 * On a narrow screen both lists fold away behind their counts.
 */
function Attempts() {
  const wide = useSyncExternalStore(watchScreenWidth, () => window.matchMedia(WIDE_SCREEN).matches);
  const [unfolded, setUnfolded] = useState(false);
  const inFlight = useQuery(inFlightQuery);
  const recent = useQuery(recentQuery);
  const [message, setMessage] = useState<string | null>(null);

  const error = inFlight.error ?? recent.error;
  if (error) return <p className="danger">{error.message}</p>;
  const rows = (attempts: AttemptRow[]) =>
    attempts.map((attempt) => <AttemptItem key={attempt.id} attempt={attempt} onMessage={setMessage} />);
  const running = inFlight.data?.attempts ?? [];
  const ended = recent.data?.attempts ?? [];
  const list = (title: string, attempts: AttemptRow[]) =>
    attempts.length > 0 && (
      <section className="space-y-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h2>
        <ul className="space-y-1.5">{rows(attempts)}</ul>
      </section>
    );
  return (
    <div className="space-y-4">
      {message !== null && <p className="text-sm">{message}</p>}
      {running.length + ended.length > 0 && (
        <details open={wide || unfolded} onToggle={(event) => !wide && setUnfolded(event.currentTarget.open)}>
          <summary className="text-sm font-medium min-[60rem]:hidden">
            In flight {running.length} · Recent {ended.length}
          </summary>
          <div className="space-y-4 pt-2 min-[60rem]:pt-0">
            {list('In flight', running)}
            {list('Recent', ended)}
          </div>
        </details>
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
      const folded = item.current?.closest('details');
      if (folded) folded.open = true;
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
        'card-row flex flex-wrap items-center gap-x-2 gap-y-1 py-2 text-sm',
        // Utilities, so the warning edge beats the card-row component border.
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
  const invalidate = useInvalidateAfterAction();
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
      className="panel"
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
      {end.error && <span className="danger text-xs">{end.error.message}</span>}
    </form>
  );
}

/** Escalate to the next rung or a chosen higher Tier, with an optional note; the refusal if there is none. */
function EscalateView({ attempt, onCancel, onEscalated }: { attempt: AttemptRow; onCancel: () => void; onEscalated: (toTier: string) => void }) {
  const invalidate = useInvalidateAfterAction();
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
      <p className="panel">
        <span className="danger text-xs">{refused}</span>
        <Button type="button" variant="link" size="sm" onClick={onCancel}>
          Close
        </Button>
      </p>
    );
  }
  return (
    <form
      className="panel"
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
      {escalate.error && <span className="danger text-xs">{escalate.error.message}</span>}
    </form>
  );
}

/** Corrects an Attempt's end. Starts from what is recorded and sends only the fields changed. */
function MarkView({ attempt, onCancel, onMarked }: { attempt: AttemptRow; onCancel: () => void; onMarked: () => void }) {
  const invalidate = useInvalidateAfterAction();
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
      className="panel"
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
      {mark.error && <span className="danger text-xs">{mark.error.message}</span>}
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
  const invalidate = useInvalidateAfterAction();
  const [overrideTier, setOverrideTier] = useState<string | null>(null);
  const { data, error } = useQuery(reviewPickQuery(attempt.id));
  const start = useMutation({
    mutationFn: launchReview,
    onSuccess: (result) => {
      invalidate();
      onLaunched(result);
    },
  });

  if (error) return <p className="danger">{error.message}</p>;
  if (data === undefined) return <p className="muted">Asking the Router…</p>;

  const selected = overrideTier ?? data.pick.name;
  return (
    <form
      className="panel"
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
      {start.error && <span className="danger text-xs">{start.error.message}</span>}
    </form>
  );
}

