import type { InFlightAttempt } from '../../src/in-flight.ts';
import type { IssueGroups } from '../../src/issues.ts';
import type { Project } from '../../src/orca.ts';

export type { InFlightAttempt, IssueGroups, Project };
export type { IssueSummary, ReadyTicket } from '../../src/issues.ts';

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path);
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
