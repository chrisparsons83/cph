import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import {
  prsQuery,
  refreshPrs,
  removeWalkthroughWorktree,
  startWalkthrough,
  type KeptWalkthroughWorktree,
  type OutsidePrGroup,
  type PrRow,
} from './api.ts';
import { RefreshIcon } from './board.tsx';
import { Badge } from './components/ui/badge.tsx';
import { Button } from './components/ui/button.tsx';
import { relativeTime } from './display.ts';

const GROUPS: Array<{ group: OutsidePrGroup; title: string; folded: boolean }> = [
  { group: 'needs-review', title: 'Needs review', folded: false },
  { group: 'waiting', title: 'Waiting on author', folded: false },
  { group: 'drafts-and-bots', title: 'Drafts and bots', folded: true },
];

const VERDICTS: Record<string, string> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes requested',
  COMMENTED: 'commented',
};

/** Every Outside PR across Orca's Projects, grouped, each with a Review button that starts a Walkthrough. */
export function PrsPage() {
  const { data, error } = useQuery(prsQuery);
  const queryClient = useQueryClient();
  const refresh = useMutation({
    mutationFn: refreshPrs,
    onSuccess: async (page) => {
      await queryClient.cancelQueries({ queryKey: prsQuery.queryKey });
      queryClient.setQueryData(prsQuery.queryKey, page);
    },
  });

  return (
    <section className="space-y-4">
      <header className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg">PRs</h2>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Refresh"
          title="Refresh"
          aria-busy={refresh.isPending}
          disabled={refresh.isPending}
          onClick={() => refresh.mutate()}
          className="w-8 px-0"
        >
          <RefreshIcon className={refresh.isPending ? 'animate-spin' : undefined} />
        </Button>
        {data !== undefined && (
          <span className="muted text-xs" title={new Date(data.readAt).toLocaleString()}>
            Read <time dateTime={data.readAt}>{relativeTime(data.readAt)}</time>
          </span>
        )}
        {refresh.error && <span className="danger text-xs">{refresh.error.message}</span>}
      </header>
      {error ? (
        <p className="danger">{error.message}</p>
      ) : data === undefined ? (
        <p className="muted">Loading PRs…</p>
      ) : (
        <>
          {data.total > data.prs.length && (
            <p className="muted text-sm">
              Showing {data.prs.length} of {data.total}.
            </p>
          )}
          {GROUPS.map(({ group, title, folded }) => (
            <PrGroup key={group} title={title} folded={folded} rows={data.prs.filter((pr) => pr.group === group)} />
          ))}
          <KeptWorktrees kept={data.kept} />
        </>
      )}
    </section>
  );
}

function PrGroup({ title, folded, rows }: { title: string; folded: boolean; rows: PrRow[] }) {
  const list =
    rows.length === 0 ? (
      <p className="muted text-sm">None.</p>
    ) : (
      <ul className="space-y-1.5">
        {rows.map((row) => (
          <PrItem key={`${row.repo}#${row.number}`} pr={row} />
        ))}
      </ul>
    );
  const heading = `${title} ${rows.length}`;
  if (folded) {
    return (
      <details aria-label={title}>
        <summary className="text-sm font-medium">{heading}</summary>
        <div className="pt-2">{list}</div>
      </details>
    );
  }
  return (
    <section aria-label={title} className="space-y-1.5">
      <h3 className="text-sm">{heading}</h3>
      {list}
    </section>
  );
}

function PrItem({ pr }: { pr: PrRow }) {
  const queryClient = useQueryClient();
  const [launched, setLaunched] = useState<string | null>(null);
  const review = useMutation({
    mutationFn: startWalkthrough,
    onSuccess: (result) => setLaunched(`Opened ${result.prompt} in Orca`),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: prsQuery.queryKey }),
  });
  return (
    <li data-pr={`${pr.repo}#${pr.number}`} className="card-row flex flex-wrap items-center gap-x-2 gap-y-1 py-2 text-sm">
      <span className="muted text-xs">{pr.repo}</span>
      <a href={pr.url} target="_blank" rel="noreferrer">
        #{pr.number} {pr.title}
      </a>
      <span className="muted text-xs">
        {pr.author ?? 'ghost'} · +{pr.additions} −{pr.deletions}
        {pr.ci !== null && ` · CI ${pr.ci.toLowerCase()}`} · updated {relativeTime(pr.updatedAt)}
        {pr.verdict !== null && ` · I ${VERDICTS[pr.verdict] ?? pr.verdict.toLowerCase()}`}
      </span>
      {pr.requested && <Badge className="border-warning">requested</Badge>}
      {pr.fork && <Badge>fork</Badge>}
      {pr.draftReview && <Badge>draft review</Badge>}
      {pr.reviewing && <Badge className="border-highlight">Reviewing</Badge>}
      <Button
        type="button"
        size="sm"
        variant={pr.group === 'needs-review' ? 'default' : 'outline'}
        className="ml-auto"
        disabled={pr.reviewing || review.isPending}
        onClick={() => {
          setLaunched(null);
          review.mutate({ repo: pr.repo, pr: pr.number });
        }}
      >
        {pr.reviewed ? 'Review again' : 'Review'}
      </Button>
      {launched !== null && <span className="muted w-full text-xs">{launched}</span>}
      {review.error && <span className="danger w-full text-xs">{review.error.message}</span>}
    </li>
  );
}

/** Walkthrough worktrees a Refresh or a newer Walkthrough kept, with why, and Remove anyway. Nothing when there are none. */
function KeptWorktrees({ kept }: { kept: KeptWalkthroughWorktree[] }) {
  if (kept.length === 0) return null;
  return (
    <section aria-label="Kept Walkthrough worktrees" className="space-y-1.5">
      <h3 className="text-sm">Kept Walkthrough worktrees</h3>
      <ul className="space-y-1.5">
        {kept.map((row) => (
          <KeptItem key={row.path} kept={row} />
        ))}
      </ul>
    </section>
  );
}

function KeptItem({ kept }: { kept: KeptWalkthroughWorktree }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const remove = useMutation({
    mutationFn: removeWalkthroughWorktree,
    onSettled: () => void queryClient.invalidateQueries({ queryKey: prsQuery.queryKey }),
  });
  return (
    <li data-kept={kept.path} className="card-row flex flex-wrap items-center gap-2 text-sm">
      <span>
        {kept.repo}#{kept.pr}
      </span>
      <span className="muted text-xs">{kept.path}</span>
      <Badge className="border-warning">Kept: {kept.reason}</Badge>
      {confirming ? (
        <>
          <Button
            type="button"
            size="sm"
            aria-label={`Force-remove ${kept.path}`}
            disabled={remove.isPending}
            onClick={() => remove.mutate({ repo: kept.repo, path: kept.path })}
          >
            Remove, losing that work
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(false)}>
            Keep
          </Button>
        </>
      ) : (
        <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(true)}>
          Remove anyway
        </Button>
      )}
      {remove.error !== null && <span className="danger text-xs">{remove.error.message}</span>}
    </li>
  );
}
