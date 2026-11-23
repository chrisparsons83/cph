import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import {
  Outlet,
  RouterProvider,
  createRootRoute,
  createRoute,
  createRouter,
  useNavigate,
  useParams,
  type RouterHistory,
} from '@tanstack/react-router';

import { inFlightQuery, issuesQuery, projectsQuery, type IssueSummary, type ReadyTicket } from './api.ts';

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

const routeTree = rootRoute.addChildren([indexRoute, projectRoute]);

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
    <>
      <header>
        <h1>cph</h1>
        <ProjectPicker />
      </header>
      <InFlight />
      <Outlet />
    </>
  );
}

function ProjectPicker() {
  const navigate = useNavigate();
  const params = useParams({ strict: false });
  const current = params.owner !== undefined && params.repo !== undefined ? `${params.owner}/${params.repo}` : '';
  const { data, error } = useQuery(projectsQuery);

  if (error) return <span className="blocked">{error.message}</span>;
  return (
    <select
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
    </select>
  );
}

function InFlight() {
  const { data, error } = useQuery(inFlightQuery);
  if (error) return <p className="blocked">{error.message}</p>;
  if (data === undefined || data.attempts.length === 0) return null;
  return (
    <section>
      <h2>In flight</h2>
      <ul>
        {data.attempts.map((attempt) => (
          <li key={attempt.id}>
            {attempt.ticket} · {attempt.kind} on {attempt.tier ?? `${attempt.route.model} ${attempt.route.effort}`}{' '}
            <span className="muted">since {new Date(attempt.startedAt).toLocaleString()}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ProjectIssues() {
  const { owner, repo } = projectRoute.useParams();
  const { data, error, isPending } = useQuery(issuesQuery(`${owner}/${repo}`));

  if (error) return <p className="blocked">{error.message}</p>;
  if (isPending) return <p className="muted">Loading issues…</p>;
  return (
    <>
      <section>
        <h2>Ready to build</h2>
        {data.ready.length === 0 ? (
          <p className="muted">Nothing ready.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Issue</th>
                <th>Score</th>
                <th>Starting Tier</th>
                <th>Blockers</th>
              </tr>
            </thead>
            <tbody>
              {data.ready.map((issue) => (
                <ReadyRow key={issue.number} issue={issue} />
              ))}
            </tbody>
          </table>
        )}
      </section>
      <IssueSection title="Needs triage" issues={data.triage} />
      <IssueSection title="Wayfinder maps" issues={data.maps} />
    </>
  );
}

function ReadyRow({ issue }: { issue: ReadyTicket }) {
  const { score, startingTier, blockers } = issue;
  return (
    <tr>
      <td>
        <IssueLink issue={issue} />
      </td>
      <td>
        {score.unscored ? (
          <span className="muted">unscored</span>
        ) : (
          `${score.size} · ${score.verifiable ? 'verifiable' : 'not verifiable'}`
        )}
      </td>
      <td>{startingTier.name}</td>
      <td>
        {blockers.allClosed ? (
          <span className="muted">clear</span>
        ) : (
          <span className="blocked">
            blocked{blockers.open.length > 0 ? ` by ${blockers.open.map((blocker) => `#${blocker.number}`).join(', ')}` : ''}
          </span>
        )}
      </td>
    </tr>
  );
}

function IssueSection({ title, issues }: { title: string; issues: IssueSummary[] }) {
  if (issues.length === 0) return null;
  return (
    <section>
      <h2>{title}</h2>
      <ul>
        {issues.map((issue) => (
          <li key={issue.number}>
            <IssueLink issue={issue} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function IssueLink({ issue }: { issue: IssueSummary }) {
  return (
    <a href={issue.url} target="_blank" rel="noreferrer">
      #{issue.number} {issue.title}
    </a>
  );
}
