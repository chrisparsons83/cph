import { useMutation } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

import { launch, type BoardTicket, type PageResumeRequest, type PageLaunchResult, type PagePlanningRequest } from './api.ts';
import { AttemptPanel, endActions, reviewAction, useAttemptPanel, type Panel } from './attempt-forms.tsx';
import { SplitButton, type MainAction, type MenuAction } from './components/ui/split-button.tsx';
import { routeName } from './display.ts';
import { useInvalidateAfterAction } from './invalidate.ts';
import { LaunchView } from './launch-view.tsx';
import { ScoreView } from './score-view.tsx';
import { SessionNote } from './ticket-parts.tsx';

/** Starts a Planning session for the Project the caller is showing. */
export type Plan = (request: Omit<PagePlanningRequest, 'repo'>) => void;

/** A Ticket as its card or its detail page has it; the detail of one off the board has no stage. */
export type TicketWithStage = Omit<BoardTicket, 'stage'> & { stage: BoardTicket['stage'] | null };

/** The forms a stage button opens that aren't about an Attempt. */
type TicketForm = 'launch' | 'score';

interface TicketStageButton {
  main: MainAction;
  more?: MenuAction[];
  blocked?: string;
}

interface Openers {
  plan: Plan;
  attempt: (panel: Panel) => void;
  done: (attempt: string) => void;
  resume: (request: PageResumeRequest) => void;
  form: (form: TicketForm) => void;
  /** Implement on the Router's Starting Tier, with no form; `pending` while that launch runs. */
  implement: { start: () => void; pending: boolean };
}

/** Only an old merged Ticket leaves the board without a stage, and it is still Merged. */
function ticketStageOf({ stage, pr }: TicketWithStage): BoardTicket['stage'] | null {
  return stage ?? (pr?.state === 'merged' ? 'merged' : null);
}

/** What blocks a child from starting: "blocked by #n, #m", or just "blocked" when GitHub gave too many to check. */
export function blockedReason(blockers: BoardTicket['blockers']): string | undefined {
  if (blockers.allClosed) return undefined;
  return blockers.open.length === 0 ? 'blocked' : `blocked by ${blockers.open.map((blocker) => `#${blocker.number}`).join(', ')}`;
}

/** Resume for the card's Attempt, or null while it can't be resumed. */
function resumeAttempt({ attempt }: TicketWithStage, resume: Openers['resume']): StageResume | null {
  return attempt?.resume.available === true
    ? { label: 'Resume', onSelect: () => resume({ family: 'attempt', id: attempt.id }) }
    : null;
}

/** Resume for the Ticket's Review, or null while it can't be resumed. */
function resumeReview({ review }: TicketWithStage, resume: Openers['resume']): StageResume | null {
  const id = review?.id ?? null;
  return id !== null && review?.resume?.available === true
    ? { label: 'Resume', onSelect: () => resume({ family: 'review', id }) }
    : null;
}

type StageResume = Pick<MenuAction, 'label' | 'onSelect'>;

/** What each Ticket stage's button offers, or null when the stage has nothing to do. */
function ticketStageButton(ticket: TicketWithStage, open: Openers): TicketStageButton | null {
  const { issue, attempt } = ticket;
  const mark = { label: 'Mark', onSelect: () => open.attempt('mark') };
  switch (ticketStageOf(ticket)) {
    case 'planning':
      return {
        main: { label: 'Grill', onSelect: () => open.plan({ button: 'grill-issue', issue }) },
        more: [
          { label: 'Triage', onSelect: () => open.plan({ button: 'triage', issue }) },
          { label: 'Diagnose', onSelect: () => open.plan({ button: 'diagnose', issue }) },
          { label: 'Send to wayfinder', onSelect: () => open.plan({ button: 'wayfinder', issue }) },
        ],
        blocked: ticket.session === null ? undefined : 'a planning session is open',
      };
    case 'ready': {
      const blocked = blockedReason(ticket.blockers);
      // An Unscored Ticket's launch form asks for the missing Size or Verifiable, so its main
      // action already opens the form and needs no Implement on….
      if (ticket.score.unscored) return { main: { label: 'Implement', onSelect: () => open.form('launch') }, blocked };
      return {
        main: { label: 'Implement', onSelect: open.implement.start, disabled: open.implement.pending },
        more: [{ label: 'Implement on…', onSelect: () => open.form('launch') }],
        blocked,
      };
    }
    case 'implementing': {
      if (attempt === null) return null;
      const rest = [...endActions(attempt, open.attempt, open.done), mark];
      const review = reviewAction(attempt.review, open.attempt);
      const resume = resumeAttempt(ticket, open.resume);
      return resume === null ? { main: review, more: rest } : { main: resume, more: [review, ...rest] };
    }
    case 'in-review': {
      if (attempt === null) return null;
      const resume = resumeAttempt(ticket, open.resume) ?? resumeReview(ticket, open.resume);
      // An Attempt with no end reason must be marked before it can be reviewed.
      if (resume !== null) return { main: resume, more: attempt.endReason === null ? [mark] : [] };
      if (ticket.review?.open === true) return null;
      return { main: attempt.endReason === null ? mark : reviewAction(attempt.review, open.attempt) };
    }
    case 'pr-open': {
      const url = ticket.prLink?.url ?? null;
      const resume = resumeReview(ticket, open.resume);
      return {
        main:
          url === null
            ? { label: 'Open PR', onSelect: () => {}, disabled: true, title: 'GitHub gave no link for this PR' }
            : { label: 'Open PR', href: url },
        more: [...(resume === null ? [] : [resume]), ...(attempt === null ? [] : [mark])],
      };
    }
    case 'merged':
      return ticket.score.unscored ? { main: { label: 'Score', onSelect: () => open.form('score') } } : null;
    case null:
      return null;
  }
}

/**
 * A Ticket's one stage button and whatever form it has open, the same on its card and its detail
 * page. The caller places the two, and remounts it when the Ticket changes stage or Attempt.
 */
export function useTicketStageActions(
  ticket: TicketWithStage,
  { onPlan, onMessage }: { onPlan: Plan; onMessage: (message: string | null) => void },
): { button: ReactNode; panel: ReactNode } {
  const { panel, open, close, done, resume, actionError } = useAttemptPanel(onMessage);
  const [form, setForm] = useState<TicketForm | null>(null);
  const invalidate = useInvalidateAfterAction();
  const launched = (result: PageLaunchResult) =>
    onMessage(`Implement ${result.key} on ${result.tier ?? routeName(result.route)}. Opening in Orca…`);
  const implement = useMutation({
    mutationFn: launch,
    onSuccess: (result) => {
      invalidate(ticket);
      launched(result);
    },
  });
  const stage = ticketStageOf(ticket);
  const offered = ticketStageButton(ticket, {
    plan: onPlan,
    attempt: open,
    done,
    resume,
    form: (next) => {
      onMessage(null);
      implement.reset();
      setForm(form === next ? null : next);
    },
    implement: {
      start: () => {
        onMessage(null);
        setForm(null);
        implement.mutate({ repo: ticket.repo, issue: ticket.issue, kind: 'implement', size: null, verifiable: null, tier: null, route: null });
      },
      pending: implement.isPending,
    },
  });
  const closeForm = () => setForm(null);
  return {
    button:
      offered === null ? null : (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {stage === 'planning' && <SessionNote session={ticket.session} />}
          <SplitButton issue={ticket.issue} {...offered} />
        </div>
      ),
    panel: (
      <>
        {form === 'launch' && stage === 'ready' && (
          <LaunchView
            repo={ticket.repo}
            issue={ticket.issue}
            onCancel={closeForm}
            onLaunched={(result) => {
              closeForm();
              launched(result);
            }}
          />
        )}
        {implement.error && stage === 'ready' && <p className="danger text-xs">{implement.error.message}</p>}
        {form === 'score' && stage === 'merged' && ticket.score.unscored && (
          <ScoreView ticket={ticket} onCancel={closeForm} onScored={closeForm} />
        )}
        {ticket.attempt !== null && <AttemptPanel attempt={ticket.attempt} panel={panel} onClose={close} actionError={actionError} />}
      </>
    ),
  };
}
