import { useQueryClient } from '@tanstack/react-query';

import { ISSUE_CONTENT_KEY } from './api.ts';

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
