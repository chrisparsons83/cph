import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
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

import { inFlightQuery, projectsQuery, prsQuery, recentQuery, type AttemptRow } from './api.ts';
import { DEFAULT_WINDOW_DAYS as DEFAULT_DAYS } from '../../src/report-format.ts';
import { AttemptPanel, reviewAction, useAttemptPanel } from './attempt-forms.tsx';
import { NativeSelect } from './components/ui/native-select.tsx';
import type { MenuAction } from './components/ui/split-button.tsx';
import { ProjectBoard } from './board.tsx';
import { PrsPage } from './prs.tsx';
import { IdeaPage } from './idea.tsx';
import { useLiveUpdates } from './invalidate.ts';
import { cn } from './lib/utils.ts';
import { GithubBanner, GithubReadout } from './github-readout.tsx';
import { QuotaReadout } from './quota-readout.tsx';
import { ReportView } from './report.tsx';
import { FinishedChip, InterruptedChip, RowActions } from './ticket-parts.tsx';
import { TicketPage } from './ticket.tsx';
import { UpdateBanner } from './update-banner.tsx';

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

/** A static path, so the router prefers it to the Ticket route's `$number`. */
const ideaRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/projects/$owner/$repo/tickets/new',
  component: Idea,
});

function Idea() {
  const { owner, repo } = ideaRoute.useParams();
  return <IdeaPage key={`${owner}/${repo}`} repo={`${owner}/${repo}`} />;
}

const recentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/recent',
  component: Recent,
});

const prsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/prs',
  component: PrsPage,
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

const routeTree = rootRoute.addChildren([indexRoute, projectRoute, ideaRoute, ticketRoute, recentRoute, prsRoute, reportRoute]);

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

const NAV_LINK =
  'inline-flex h-9 items-center rounded-md px-2.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground data-[status=active]:bg-muted data-[status=active]:text-highlight';

/** The Project last opened, so the nav can lead back to it from Recent and Report. */
const LAST_PROJECT_KEY = 'cph.ui.project';

function rememberedProject(): { owner: string; repo: string } | null {
  try {
    const [owner, repo, ...rest] = (window.localStorage.getItem(LAST_PROJECT_KEY) ?? '').split('/');
    return owner !== undefined && owner !== '' && repo !== undefined && repo !== '' && rest.length === 0
      ? { owner, repo }
      : null;
  } catch {
    return null;
  }
}

function useRememberProject(): void {
  const params = useParams({ strict: false });
  useEffect(() => {
    if (params.owner !== undefined && params.repo !== undefined) {
      try {
        window.localStorage.setItem(LAST_PROJECT_KEY, `${params.owner}/${params.repo}`);
      } catch {
        // A browser with storage turned off still works; it just forgets the Project.
      }
    }
  }, [params.owner, params.repo]);
}

function Layout() {
  useRememberProject();
  useLiveUpdates();
  return (
    <div className="space-y-6">
      <UpdateBanner />
      <GithubBanner />
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border pb-3">
        <h1 className="text-lg font-semibold tracking-tight">
          <Link to="/" activeOptions={{ exact: true }} className="text-foreground no-underline hover:no-underline">
            cph
          </Link>
        </h1>
        <nav aria-label="Primary" className="flex flex-wrap items-center gap-1">
          <BoardLink />
          <NavLink to="/recent">Recent</NavLink>
          <PrsLink />
          <NavLink to="/report">Report</NavLink>
        </nav>
        <QuotaReadout />
        <GithubReadout />
        <div className="w-full sm:ml-auto sm:w-auto">
          <ProjectPicker />
        </div>
      </header>
      <InFlight />
      <Outlet />
    </div>
  );
}

/** The PRs page, with how many Outside PRs need my review; the count comes from the server's GitHub cache. */
function PrsLink() {
  const { data } = useQuery(prsQuery);
  const count = data?.counts['needs-review'] ?? 0;
  return (
    <NavLink to="/prs">
      PRs
      {count > 0 && (
        <>
          {' '}
          <span title={`${count} need review`} className="rounded-full bg-muted px-1.5 text-xs">
            {count}
          </span>
        </>
      )}
    </NavLink>
  );
}

function NavLink({ to, children }: { to: '/' | '/recent' | '/prs' | '/report'; children: ReactNode }) {
  return (
    <Link to={to} className={NAV_LINK} activeOptions={to === '/' ? { exact: true } : undefined}>
      {children}
    </Link>
  );
}

/**
 * The Board is whichever Project the page is showing, or the last one it showed. With no Project
 * at all (a first visit to Recent or Report), the link leads back to the project picker.
 */
function BoardLink() {
  const params = useParams({ strict: false });
  const project =
    params.owner !== undefined && params.repo !== undefined ? { owner: params.owner, repo: params.repo } : rememberedProject();
  return project === null ? (
    <NavLink to="/">Board</NavLink>
  ) : (
    <Link to="/projects/$owner/$repo" params={project} activeOptions={{ exact: true }} className={NAV_LINK}>
      Board
    </Link>
  );
}

function ProjectPicker() {
  const navigate = useNavigate();
  const params = useParams({ strict: false });
  const remembered = rememberedProject();
  const current =
    params.owner !== undefined && params.repo !== undefined
      ? `${params.owner}/${params.repo}`
      : remembered === null
        ? ''
        : `${remembered.owner}/${remembered.repo}`;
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

/** From this width the page has room to keep the In flight list open. */
const WIDE_SCREEN = '(min-width: 60rem)';

function watchScreenWidth(changed: () => void): () => void {
  const media = window.matchMedia(WIDE_SCREEN);
  media.addEventListener('change', changed);
  return () => media.removeEventListener('change', changed);
}

/**
 * In-flight Attempts, above whatever page is showing. They can be ended (done, escalate,
 * abandon), and any can be corrected through the mark form. On a narrow screen they fold away.
 */
function InFlight() {
  const wide = useSyncExternalStore(watchScreenWidth, () => window.matchMedia(WIDE_SCREEN).matches);
  const [unfolded, setUnfolded] = useState(false);
  const { data, error } = useQuery(inFlightQuery);
  const [message, setMessage] = useState<string | null>(null);

  if (error) return <p className="danger">{error.message}</p>;
  const running = data?.attempts ?? [];
  if (running.length === 0) return null;
  return (
    <div className="space-y-4">
      {message !== null && <p className="text-sm">{message}</p>}
      <details open={wide || unfolded} onToggle={(event) => !wide && setUnfolded(event.currentTarget.open)}>
        <summary className="text-sm font-medium min-[60rem]:hidden">In flight {running.length}</summary>
        <div className="space-y-4 pt-2 min-[60rem]:pt-0">
          <section className="space-y-2">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">In flight</h2>
            <AttemptRows attempts={running} onMessage={setMessage} />
          </section>
        </div>
      </details>
    </div>
  );
}

/**
 * Ended Attempts that may still need a Review, plus the last week's Settled ones. This is a page
 * of its own, reached from the nav, so the board is not buried under a long history.
 */
function Recent() {
  const { data, error } = useQuery(recentQuery);
  const [message, setMessage] = useState<string | null>(null);

  if (error) return <p className="danger">{error.message}</p>;
  const attempts = data?.attempts ?? [];
  return (
    <section className="space-y-3">
      <header className="space-y-1">
        <h2 className="text-lg">Recent</h2>
        <p className="muted text-sm">Ended Attempts that may still need a Review, plus the last week&rsquo;s Settled ones.</p>
      </header>
      {message !== null && <p className="text-sm">{message}</p>}
      {data === undefined ? (
        <p className="muted">Loading recent Attempts…</p>
      ) : attempts.length === 0 ? (
        <p className="muted">No recent Attempts.</p>
      ) : (
        <AttemptRows attempts={attempts} onMessage={setMessage} />
      )}
    </section>
  );
}

function AttemptRows({ attempts, onMessage }: { attempts: AttemptRow[]; onMessage: (message: string | null) => void }) {
  return (
    <ul className="space-y-1.5">
      {attempts.map((attempt) => (
        <AttemptItem key={attempt.id} attempt={attempt} onMessage={onMessage} />
      ))}
    </ul>
  );
}

/** Since when an in-flight Attempt has run, or how and when it ended; an annotation-only end has no time. */
function attemptWhen(attempt: AttemptRow): string {
  if (attempt.inFlight) return `since ${new Date(attempt.startedAt).toLocaleString()}`;
  const how = attempt.endReason ?? 'ended';
  return attempt.endedAt === null ? how : `${how} ${new Date(attempt.endedAt).toLocaleString()}`;
}

function AttemptItem({ attempt, onMessage }: { attempt: AttemptRow; onMessage: (message: string | null) => void }) {
  const { panel, setPanel, open, close, done, actionError } = useAttemptPanel(onMessage, attempt.needsMark ? 'mark' : null);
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
  // Escalate stays enabled here: the in-flight list shows a refusal in the Escalate form itself.
  const actions: MenuAction[] = [];
  if (inFlight) {
    actions.push(
      { label: 'Done', onSelect: () => done(attempt.id) },
      { label: 'Escalate', onSelect: () => open('escalate') },
      { label: 'Abandon', onSelect: () => open('abandon'), destructive: true },
    );
  }
  actions.push(reviewAction(attempt.review, open));
  actions.push({ label: 'Mark', onSelect: () => open('mark') });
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
      {attempt.finished && <FinishedChip />}
      {attempt.interrupted && <InterruptedChip />}
      <RowActions label={`Actions for ${attempt.ticket}`} actions={actions} />
      {attempt.review.reason !== null && <span className="muted w-full text-xs"> {attempt.review.reason}</span>}
      <AttemptPanel attempt={attempt} panel={panel} onClose={close} actionError={actionError} />
    </li>
  );
}
