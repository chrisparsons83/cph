import { useQueryClient } from '@tanstack/react-query';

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
  };
}
