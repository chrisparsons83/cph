import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';

import { removeWorktree, type BoardTicket } from './api.ts';
import { Badge } from './components/ui/badge.tsx';
import { Button } from './components/ui/button.tsx';
import { useInvalidateAfterAction } from './invalidate.ts';

/**
 * Why a Refresh left a finished worktree in place, and Remove anyway, which asks once
 * before it forces the worktree out; not offered while an Attempt is in flight there. Not a Needs-you flag.
 */
export function WorktreeKept({
  ticket,
}: {
  ticket: Pick<BoardTicket, 'repo' | 'issue' | 'worktreeKept' | 'worktreeRemovable'>;
}) {
  const invalidate = useInvalidateAfterAction();
  const [confirming, setConfirming] = useState(false);
  const remove = useMutation({ mutationFn: removeWorktree, onSettled: () => invalidate(ticket) });
  if (ticket.worktreeKept === null) {
    return null;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <Badge className="border-warning">Worktree kept: {ticket.worktreeKept}</Badge>
      {ticket.worktreeRemovable && (confirming ? (
        <>
          <Button
            type="button"
            size="sm"
            aria-label={`Force-remove the worktree of #${ticket.issue}`}
            disabled={remove.isPending}
            onClick={() => remove.mutate({ repo: ticket.repo, issue: ticket.issue })}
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
      ))}
      {remove.error !== null && <span className="danger text-xs">{remove.error.message}</span>}
    </span>
  );
}
