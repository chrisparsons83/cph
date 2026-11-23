import type { InFlightAttempt } from '../../src/in-flight.ts';
import type { IssueGroups } from '../../src/issues.ts';
import type { Project } from '../../src/orca.ts';
import type { Size } from '../../src/router.ts';
import type { LaunchPick, PageLaunchRequest, PageLaunchResult } from '../../src/ui-launch.ts';

export type { InFlightAttempt, IssueGroups, LaunchPick, PageLaunchRequest, PageLaunchResult, Project };
export type { IssueSummary, ReadyTicket } from '../../src/issues.ts';
export type { Harness, RouteChoice } from '../../src/config.ts';
export type { BuildKind } from '../../src/pending.ts';
export type { Size } from '../../src/router.ts';

async function getJson<T>(path: string): Promise<T> {
  return readJson<T>(path, await fetch(path));
}

async function postJson<T>(path: string, payload: unknown): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return readJson<T>(path, response);
}

async function readJson<T>(path: string, response: Response): Promise<T> {
  const body = (await response.json()) as T & { error?: string };
  if (!response.ok) {
    throw new Error(body.error ?? `${path}: HTTP ${response.status}`);
  }
  return body;
}

export const projectsQuery = {
  queryKey: ['projects'],
  queryFn: () => getJson<{ projects: Project[] }>('/api/projects'),
};

export const inFlightQuery = {
  queryKey: ['in-flight'],
  queryFn: () => getJson<{ attempts: InFlightAttempt[] }>('/api/in-flight'),
};

export function issuesQuery(repo: string) {
  return {
    queryKey: ['issues', repo],
    queryFn: () => getJson<IssueGroups>(`/api/issues?repo=${encodeURIComponent(repo)}`),
  };
}

/** The Router's pick for an issue, given any scores entered on the page for missing labels. */
export function pickQuery(repo: string, issue: number, size: Size | null, verifiable: boolean | null) {
  const params = new URLSearchParams({ repo, issue: String(issue) });
  if (size !== null) params.set('size', size.toLowerCase());
  if (verifiable !== null) params.set('verifiable', verifiable ? 'yes' : 'no');
  return {
    queryKey: ['pick', repo, issue, size, verifiable],
    queryFn: () => getJson<LaunchPick>(`/api/pick?${params.toString()}`),
  };
}

export function launch(request: PageLaunchRequest): Promise<PageLaunchResult> {
  return postJson<PageLaunchResult>('/api/launch', request);
}
