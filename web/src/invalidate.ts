import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { changesQuery, ISSUE_CONTENT_KEY } from './api.ts';

/** The reads of Attempts, which an action or a sweep can change. */
export function useInvalidateAttempts() {
  const queryClient = useQueryClient();
  return () => {
    for (const key of ['in-flight', 'recent', 'report']) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  };
}

/** Everything an action on the page can change, the Project board and open Ticket included. */
export function useInvalidateAfterAction() {
  const queryClient = useQueryClient();
  const attempts = useInvalidateAttempts();
  return () => {
    attempts();
    void queryClient.invalidateQueries({ queryKey: ['board'] });
    void queryClient.invalidateQueries({ queryKey: ['ticket'] });
    void queryClient.invalidateQueries({ queryKey: ['quota'] });
    // An action can open a PR, so the Ticket's PR list rereads GitHub too.
    void queryClient.invalidateQueries({ queryKey: ISSUE_CONTENT_KEY });
  };
}

/**
 * Keeps the page caught up by itself: when the store's revision moves (new snapshots, or work
 * that started or stopped being Finished), the board, the Ticket and In flight are read again.
 */
export function useLiveUpdates() {
  const queryClient = useQueryClient();
  const { data } = useQuery(changesQuery);
  const seen = useRef<string | null>(null);
  const revision = data?.revision ?? null;

  useEffect(() => {
    if (revision === null) return;
    if (seen.current !== null && seen.current !== revision) {
      for (const key of ['board', 'ticket', 'in-flight']) {
        void queryClient.invalidateQueries({ queryKey: [key] });
      }
    }
    seen.current = revision;
  }, [revision]);
}
