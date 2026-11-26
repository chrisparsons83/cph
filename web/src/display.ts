import type { RouteChoice } from './api.ts';

/** A Route as the page names it: harness, model and effort on one line. */
export function routeName(route: RouteChoice): string {
  return `${route.harness}:${route.model}:${route.effort}`;
}

/** How long something has run or took, to its two largest units: "45m", "2h 5m", "3d 4h". */
export function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'under 1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** A Project's `owner/repo` slug as the router's `$owner` and `$repo` params. */
export function repoParams(repo: string): { owner: string; repo: string } {
  const [owner = '', name = ''] = repo.split('/');
  return { owner, repo: name };
}
