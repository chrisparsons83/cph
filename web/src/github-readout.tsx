import { useQuery } from '@tanstack/react-query';

import { githubQuery } from './api.ts';

/** `HH:MM` on the page's own clock. */
function clock(iso: string): string {
  const time = new Date(iso);
  return `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
}

/**
 * cph's own `gh` calls this hour beside GitHub's remaining budget; the gap is the agents' share.
 * Hidden when the read fails or GitHub's budget hasn't been read yet and cph has made no calls.
 */
export function GithubReadout() {
  const { data } = useQuery(githubQuery);
  if (data === undefined) return null;
  const budget =
    data.remaining !== null && data.limit !== null
      ? `${data.remaining.toLocaleString()} / ${data.limit.toLocaleString()}`
      : null;
  return (
    <div aria-label="GitHub" role="group" className="flex flex-col gap-0.5 text-xs tabular-nums">
      <span title="gh calls cph made this hour">cph {data.calls.toLocaleString()} calls</span>
      {budget !== null && (
        <span
          className="muted"
          title={data.resetAt === null ? undefined : `GitHub's GraphQL budget; resets ${new Date(data.resetAt).toLocaleTimeString()}`}
        >
          GitHub {budget}
        </span>
      )}
    </div>
  );
}

/** One line while cph is holding off GitHub after a rate limit. */
export function GithubBanner() {
  const { data } = useQuery(githubQuery);
  if (data?.blockedUntil == null) return null;
  return (
    <p role="status" className="danger text-sm">
      GitHub limit, back at {clock(data.blockedUntil)}
    </p>
  );
}
