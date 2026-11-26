import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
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

import { inFlightQuery, projectsQuery, recentQuery, type AttemptRow } from './api.ts';
import { DEFAULT_WINDOW_DAYS as DEFAULT_DAYS } from '../../src/report-format.ts';
import { AttemptPanel, useAttemptPanel } from './attempt-forms.tsx';
import { Button } from './components/ui/button.tsx';
import { NativeSelect } from './components/ui/native-select.tsx';
import { ProjectBoard } from './board.tsx';
import { cn } from './lib/utils.ts';
import { ReportView } from './report.tsx';
import { TicketPage } from './ticket.tsx';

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

const ticketRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/projects/$owner/$repo/tickets/$number',
  component: Ticket,
});

function Ticket() {
  const { owner, repo, number } = ticketRoute.useParams();
  return <TicketPage key={`${owner}/${repo}#${number}`} repo={`${owner}/${repo}`} issue={Number(number)} />;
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

const routeTree = rootRoute.addChildren([indexRoute, projectRoute, ticketRoute, reportRoute]);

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

/** Since when an in-flight Attempt has run, or how and when it ended; an annotation-only end has no time. */
function attemptWhen(attempt: AttemptRow): string {
  if (attempt.inFlight) return `since ${new Date(attempt.startedAt).toLocaleString()}`;
  const how = attempt.endReason ?? 'ended';
  return attempt.endedAt === null ? how : `${how} ${new Date(attempt.endedAt).toLocaleString()}`;
}

function AttemptItem({ attempt, onMessage }: { attempt: AttemptRow; onMessage: (message: string | null) => void }) {
  const { panel, setPanel, open, close } = useAttemptPanel(onMessage, attempt.needsMark ? 'mark' : null);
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
      <AttemptPanel attempt={attempt} panel={panel} onClose={close} />
    </li>
  );
}
