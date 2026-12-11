import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, type ReactNode } from 'react';

import { grade, gradingQuery, ruleGrade, skipRetro, startRetro, type OpenDisagreement, type OpenRetroCandidate } from './api.ts';
import { Button } from './components/ui/button.tsx';
import { useInvalidateAfterAction } from './invalidate.ts';
import { GradeText } from './ticket-parts.tsx';

/**
 * The lines an Attempt needs me for, each with its own buttons. The Report's Needs you and the
 * Ticket detail page both show these.
 */

/** One thing an Attempt needs: what it is, then the buttons that clear it. */
export function NeedLine({ reason, text, children, error }: { reason: string; text: ReactNode; children: ReactNode; error?: string | null }) {
  return (
    <div data-line={reason} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <div className="min-w-0 flex-1 basis-64">{text}</div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
      {error != null && <p className="danger w-full whitespace-pre-line text-xs">{error}</p>}
    </div>
  );
}

/** Both sides of a Grader disagreement, with a button for whichever I call right. */
export function DisagreementLine({ attempt, disagreement }: { attempt: string; disagreement: OpenDisagreement }) {
  const invalidate = useInvalidateAfterAction();
  const rule = useMutation({ mutationFn: ruleGrade, onSettled: () => invalidate() });
  const button = (right: 'v1' | 'grader', label: string) => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={rule.isPending || rule.isSuccess}
      onClick={() => rule.mutate({ attempt, run: disagreement.run, right })}
    >
      {label}
    </Button>
  );
  return (
    <NeedLine
      reason="disagreement"
      error={rule.error?.message}
      text={
        <>
          <p>
            Grade v1 <GradeText grade={disagreement.grade} />: {disagreement.gradeReason}
          </p>
          <p>
            Grader <GradeText grade={disagreement.graderGrade} />: {disagreement.graderReason}
          </p>
        </>
      }
    >
      {button('v1', 'Grade v1 right')}
      {button('grader', 'Grader right')}
    </NeedLine>
  );
}

/**
 * When to read again after Start retro, since the wrapper records the Retro session some time after
 * Orca answers. It gives up after the last, so a tab that never starts isn't asked after for ever.
 */
const RETRO_REREAD_MS = [1_000, 3_000, 7_000, 15_000, 30_000];

/** A Retro candidate: start its Retro session, or skip it for good. */
export function RetroLine({ attempt, retro }: { attempt: string; retro: OpenRetroCandidate }) {
  const invalidate = useInvalidateAfterAction();
  const start = useMutation({ mutationFn: startRetro, onSettled: () => invalidate() });
  const skip = useMutation({ mutationFn: skipRetro, onSettled: () => invalidate() });
  // The line goes once the Retro session has started, which unmounts this and ends the reading.
  useEffect(() => {
    if (!start.isSuccess) return;
    const timers = RETRO_REREAD_MS.map((delay) => setTimeout(() => invalidate(), delay));
    return () => timers.forEach(clearTimeout);
  }, [start.isSuccess]);
  const busy = start.isPending || skip.isPending || skip.isSuccess;
  return (
    <NeedLine
      reason="retro"
      error={start.error?.message ?? skip.error?.message}
      text={
        <>
          <span className="muted">
            Retro candidate, environment Blame {retro.inferred ? '(inferred)' : '(mine)'}
          </span>
          {retro.graderReason !== null && <>: {retro.graderReason}</>}
        </>
      }
    >
      {start.isSuccess && <span className="muted text-xs">Opening in Orca…</span>}
      <Button type="button" size="sm" disabled={busy || start.isSuccess} onClick={() => start.mutate({ attempt })}>
        Start retro
      </Button>
      {/* Skip stays open after a start: if the tab never opens, the line can still be cleared. */}
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => skip.mutate({ attempt })}>
        Skip
      </Button>
    </NeedLine>
  );
}

/** How often the page asks after a grading run, while one is going. */
const GRADING_POLL_MS = 1000;

/**
 * The page's grading run, and how to start one. When a run ends, everything it can change is read
 * again.
 */
export function useGrading() {
  const queryClient = useQueryClient();
  const invalidate = useInvalidateAfterAction();
  const { data } = useQuery({
    ...gradingQuery,
    refetchInterval: (query) => (query.state.data?.running != null ? GRADING_POLL_MS : false),
  });
  const start = useMutation({
    mutationFn: grade,
    onSuccess: async (status) => {
      // A read still on its way was asked for before the run started, so it must not land after it.
      await queryClient.cancelQueries({ queryKey: gradingQuery.queryKey });
      queryClient.setQueryData(gradingQuery.queryKey, status);
    },
    // Refused, as when a run started elsewhere is still going: read how things stand.
    onError: () => {
      invalidate();
      void queryClient.invalidateQueries({ queryKey: gradingQuery.queryKey });
    },
  });
  const running = data?.running ?? null;
  const wasRunning = useRef(false);
  useEffect(() => {
    if (running !== null) {
      wasRunning.current = true;
    } else if (wasRunning.current) {
      wasRunning.current = false;
      invalidate();
    }
  }, [running === null]);
  return { running, failed: data?.failed ?? null, start };
}

/** A line with the button that runs `cph grade`: over every ungraded Attempt, or over one. */
export function GradeLine({
  grading,
  attempt,
  text,
}: {
  grading: ReturnType<typeof useGrading>;
  /** Absent for Grade all. */
  attempt?: string;
  text: ReactNode;
}) {
  const { running, failed, start } = grading;
  // The Attempt a run names to be this line's own: none for Grade all.
  const target = attempt ?? null;
  // Grade all speaks only for its own run; one Attempt's line also for a run that takes it in.
  const mine = running !== null && (running.attempt === null || running.attempt === target);
  const complaint = failed !== null && failed.attempt === target ? failed.message : null;
  return (
    <NeedLine reason="ungraded" text={text} error={start.error?.message ?? complaint}>
      <Button
        type="button"
        size="sm"
        disabled={running !== null || start.isPending}
        onClick={() => start.mutate({ attempt })}
      >
        {mine ? `Grading ${running.attempts}…` : target === null ? 'Grade all' : 'Grade'}
      </Button>
    </NeedLine>
  );
}
