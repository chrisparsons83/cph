import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { changesQuery, ISSUE_CONTENT_KEY } from './api.ts';

/** The Ticket an action touched, as far as the caller knows it. */
export interface TouchedTicket {
  repo: string;
  issue: number | null;
}

/** The reads of Attempts, which an action or a sweep can change. */
export function useInvalidateAttempts() {
  const queryClient = useQueryClient();
  return () => {
    for (const key of ['in-flight', 'recent', 'report']) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  };
}

/**
 * Everything an action on the page can change, the Project board and open Ticket included. The
 * issue content (description, comments, PRs) of the Ticket the action touched is read again, and
 * no other Ticket's.
 */
export function useInvalidateAfterAction() {
  const queryClient = useQueryClient();
  const attempts = useInvalidateAttempts();
  return (touched?: TouchedTicket | null) => {
    attempts();
    void queryClient.invalidateQueries({ queryKey: ['board'] });
    void queryClient.invalidateQueries({ queryKey: ['ticket'] });
    void queryClient.invalidateQueries({ queryKey: ['quota'] });
    void queryClient.invalidateQueries({ queryKey: ['github'] });
    if (touched?.issue != null) {
      // An action can open a PR, so the Ticket's PR list rereads too.
      void queryClient.invalidateQueries({ queryKey: [...ISSUE_CONTENT_KEY, touched.repo, touched.issue] });
    }
  };
}

/**
 * Keeps the page caught up by itself: when the store's revision moves (new snapshots, or work
 * that started or stopped being Finished), the board, the Ticket, the PRs page and every read of
 * Attempts (In flight, Recent, the report) are read again.
 */
export function useLiveUpdates() {
  const queryClient = useQueryClient();
  const attempts = useInvalidateAttempts();
  const { data } = useQuery(changesQuery);
  const seen = useRef<string | null>(null);
  const revision = data?.revision ?? null;

  useEffect(() => {
    if (revision === null) return;
    if (seen.current !== null && seen.current !== revision) {
      attempts();
      void queryClient.invalidateQueries({ queryKey: ['board'] });
      void queryClient.invalidateQueries({ queryKey: ['ticket'] });
      // A Walkthrough that ended may have posted a review; the server reads GitHub again for it.
      void queryClient.invalidateQueries({ queryKey: ['prs'] });
    }
    seen.current = revision;
  }, [revision]);
}
