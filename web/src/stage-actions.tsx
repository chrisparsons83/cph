import { useState, type ReactNode } from 'react';

import type { BoardTicket, PagePlanningRequest } from './api.ts';
import { AttemptPanel, reviewAction, useAttemptPanel, type Panel } from './attempt-forms.tsx';
import { SplitButton, type MainAction, type MenuAction } from './components/ui/split-button.tsx';
import { routeName } from './display.ts';
import { LaunchView } from './launch-view.tsx';
import { ScoreView } from './score-view.tsx';
import { SessionNote } from './ticket-parts.tsx';

/** Starts a Planning session for the Project the caller is showing. */
export type Plan = (request: Omit<PagePlanningRequest, 'repo'>) => void;

/** A Ticket as its card or its detail page has it; the detail of one off the board has no stage. */
export type StageTicket = Omit<BoardTicket, 'stage'> & { stage: BoardTicket['stage'] | null };

/** The forms a stage button opens that aren't about an Attempt. */
type TicketForm = 'launch' | 'score';

interface StageButton {
  main: MainAction;
  more?: MenuAction[];
  blocked?: string;
}

interface Openers {
  plan: Plan;
  attempt: (panel: Panel) => void;
  form: (form: TicketForm) => void;
}

/** Only an old merged Ticket leaves the board without a stage, and it is still Merged. */
function stageOf({ stage, pr }: StageTicket): BoardTicket['stage'] | null {
  return stage ?? (pr?.state === 'merged' ? 'merged' : null);
}

/** What each Ticket stage's button offers, or null when the stage has nothing to do. */
function stageButton(ticket: StageTicket, open: Openers): StageButton | null {
  const { issue, attempt } = ticket;
  const mark = { label: 'Mark', onSelect: () => open.attempt('mark') };
  switch (stageOf(ticket)) {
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
    case 'ready':
      return { main: { label: 'Implement', onSelect: () => open.form('launch') } };
    case 'implementing': {
      if (attempt === null) return null;
      const refused = attempt.escalation?.refused ?? null;
      return {
        main: reviewAction(attempt.review, open.attempt),
        more: [
          { label: 'Done', onSelect: () => open.attempt('done') },
          { label: 'Escalate', onSelect: () => open.attempt('escalate'), disabled: refused !== null, title: refused ?? undefined },
          { label: 'Abandon', onSelect: () => open.attempt('abandon'), destructive: true },
          mark,
        ],
      };
    }
    case 'in-review':
      if (attempt === null || ticket.review?.open === true) return null;
      // An Attempt with no end reason must be marked before it can be reviewed.
      return { main: attempt.endReason === null ? mark : reviewAction(attempt.review, open.attempt) };
    case 'pr-open': {
      const url = ticket.prLink?.url ?? null;
      return {
        main:
          url === null
            ? { label: 'Open PR', onSelect: () => {}, disabled: true, title: 'GitHub gave no link for this PR' }
            : { label: 'Open PR', href: url },
        more: attempt === null ? [] : [mark],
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
export function useStageActions(
  ticket: StageTicket,
  { onPlan, onMessage }: { onPlan: Plan; onMessage: (message: string | null) => void },
): { button: ReactNode; panel: ReactNode } {
  const { panel, open, close } = useAttemptPanel(onMessage);
  const [form, setForm] = useState<TicketForm | null>(null);
  const stage = stageOf(ticket);
  const offered = stageButton(ticket, {
    plan: onPlan,
    attempt: open,
    form: (next) => {
      onMessage(null);
      setForm(form === next ? null : next);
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
              onMessage(`Implement ${result.key} on ${result.tier ?? routeName(result.route)}. Opening in Orca…`);
            }}
          />
        )}
        {form === 'score' && stage === 'merged' && ticket.score.unscored && (
          <ScoreView ticket={ticket} onCancel={closeForm} onScored={closeForm} />
        )}
        {ticket.attempt !== null && <AttemptPanel attempt={ticket.attempt} panel={panel} onClose={close} />}
      </>
    ),
  };
}
