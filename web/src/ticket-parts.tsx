import type { BoardTicket, LastOutcome, PlanningButton, PlanningKind } from './api.ts';
import { Badge } from './components/ui/badge.tsx';
import { DropdownMenu, DropdownMenuItem } from './components/ui/dropdown-menu.tsx';
import { cn } from './lib/utils.ts';

const SESSION_LABELS: Record<PlanningKind, string> = { triage: 'triaging', grill: 'grilling', wayfinder: 'wayfinding' };
const OUTCOME_LABELS: Record<LastOutcome, string> = { escalated: 'escalated', abandoned: 'abandoned', 'pr-closed': 'PR closed' };

export type NeedsYouFlag = keyof BoardTicket['needsYou'];
/** The Needs-you flags' chips, in card order. The flags never move a Ticket between stages. */
const NEEDS_YOU_LABELS: Record<NeedsYouFlag, string> = {
  unmarked: 'unmarked',
  graderDisagreement: 'grader disagreement',
  retroCandidate: 'retro candidate',
};
export const NEEDS_YOU_FLAGS = Object.keys(NEEDS_YOU_LABELS) as NeedsYouFlag[];

/** The PR's link, with when it merged on a Merged card. */
export function PrLine({ pr, mergedAt }: { pr: BoardTicket['pr']; mergedAt: string | null }) {
  if (pr === null) {
    return null;
  }
  const label = pr.number === null ? 'PR' : `PR #${pr.number}`;
  return (
    <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
      {pr.url === null ? (
        <span>{label}</span>
      ) : (
        <a href={pr.url} target="_blank" rel="noreferrer">
          {label}
        </a>
      )}
      {mergedAt !== null && (
        <span>
          merged <time dateTime={mergedAt}>{new Date(mergedAt).toLocaleString()}</time>
        </span>
      )}
    </p>
  );
}

/** A Ticket's score, Starting Tier and blockers, as its Ready card and detail page both show them. */
export function ScoreLine({ ticket, className }: { ticket: Pick<BoardTicket, 'score' | 'startingTier' | 'blockers'>; className?: string }) {
  const { score, startingTier, blockers } = ticket;
  return (
    <p className={className}>
      <span>{score.unscored ? 'unscored' : `${score.size} · ${score.verifiable ? 'verifiable' : 'not verifiable'}`}</span>
      <span>Starting Tier {startingTier.name}</span>
      {blockers.allClosed ? (
        <span className="muted">no open blockers</span>
      ) : (
        <span className="danger">
          blocked{blockers.open.length > 0 ? ` by ${blockers.open.map((blocker) => `#${blocker.number}`).join(', ')}` : ''}
        </span>
      )}
    </p>
  );
}

/** The open Planning session, then the Tiers and Grades that brought the Ticket here and how that ended. */
export function TicketChips({ ticket }: { ticket: Pick<BoardTicket, 'session' | 'path' | 'lastOutcome' | 'needsYou'> }) {
  return (
    <>
      <SessionChip session={ticket.session} />
      {ticket.path.map((step) => (
        <Badge key={step.attempt}>
          {step.rowName}
          {step.grade !== null && (
            <>
              {' '}
              <GradeText grade={step.grade} />
            </>
          )}
        </Badge>
      ))}
      {ticket.lastOutcome !== null && <Badge className="border-warning">last: {OUTCOME_LABELS[ticket.lastOutcome]}</Badge>}
      {NEEDS_YOU_FLAGS.filter((flag) => ticket.needsYou[flag]).map((flag) => (
        <Badge key={flag} className="border-warning">
          {NEEDS_YOU_LABELS[flag]}
        </Badge>
      ))}
    </>
  );
}

export function SessionChip({ session }: { session: PlanningKind | null }) {
  return session === null ? null : <Badge className="border-ring">{SESSION_LABELS[session]}</Badge>;
}

/** Says which Planning session is open for a Ticket, beside the actions it disables. */
export function SessionNote({ session }: { session: PlanningKind | null }) {
  return session === null ? null : <span className="muted text-xs">a {session} session is open</span>;
}

/** The one action a Plan menu starts: Triage, Grill this issue or Send to wayfinder. */
export interface PlanAction {
  button: Extract<PlanningButton, 'triage' | 'grill-issue' | 'wayfinder'>;
  issue: number;
}

/**
 * The Plan menu for one Ticket: Triage, Grill this issue and Send to wayfinder, kept behind one
 * dropdown so the card stays quiet. While a Planning session is open for the Ticket the menu is
 * disabled and the session's kind is shown, so a second session cannot be started from either
 * surface.
 */
export function PlanMenu({
  issue,
  session,
  onPlan,
}: {
  issue: number;
  session: PlanningKind | null;
  onPlan: (action: PlanAction) => void;
}) {
  const blocked = session !== null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <DropdownMenu
        label={`Plan #${issue}`}
        title={blocked ? 'a planning session is open' : 'Plan actions'}
        disabled={blocked}
      >
        <DropdownMenuItem label={`Triage #${issue}`} onSelect={() => onPlan({ button: 'triage', issue })}>
          Triage
        </DropdownMenuItem>
        <DropdownMenuItem label={`Grill this issue #${issue}`} onSelect={() => onPlan({ button: 'grill-issue', issue })}>
          Grill this issue
        </DropdownMenuItem>
        <DropdownMenuItem label={`Send to wayfinder #${issue}`} onSelect={() => onPlan({ button: 'wayfinder', issue })}>
          Send to wayfinder
        </DropdownMenuItem>
      </DropdownMenu>
      <SessionNote session={session} />
    </div>
  );
}

/** One item in a card's actions dropdown; the card swaps these as its stage changes. */
export interface CardAction {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  title?: string;
  destructive?: boolean;
}

/** A card's actions, behind one menu so a row never grows a row of buttons. */
export function CardActions({ issue, actions, label }: { issue: number | null; actions: CardAction[]; label?: string }) {
  if (actions.length === 0) {
    return null;
  }
  return (
    <DropdownMenu label={label ?? (issue === null ? 'Actions' : `Actions for #${issue}`)} title="Actions">
      {actions.map((action) => (
        <DropdownMenuItem
          key={action.label}
          onSelect={action.onSelect}
          disabled={action.disabled}
          title={action.title}
          destructive={action.destructive}
        >
          {action.label}
        </DropdownMenuItem>
      ))}
    </DropdownMenu>
  );
}

/** The six Ticket stages, in workflow order. */
export const TICKET_STAGES = ['planning', 'ready', 'implementing', 'in-review', 'pr-open', 'merged'] as const;

export const STAGE_LABELS: Record<BoardTicket['stage'], string> = {
  planning: 'Planning',
  ready: 'Ready',
  implementing: 'Implementing',
  'in-review': 'In review',
  'pr-open': 'PR open',
  merged: 'Merged',
};

/** Each stage's own colour, as literal classes so Tailwind keeps them. */
export const STAGE_BG: Record<BoardTicket['stage'], string> = {
  planning: 'bg-stage-planning',
  ready: 'bg-stage-ready',
  implementing: 'bg-stage-implementing',
  'in-review': 'bg-stage-in-review',
  'pr-open': 'bg-stage-pr-open',
  merged: 'bg-stage-merged',
};

export const STAGE_EDGE: Record<BoardTicket['stage'], string> = {
  planning: 'border-l-stage-planning',
  ready: 'border-l-stage-ready',
  implementing: 'border-l-stage-implementing',
  'in-review': 'border-l-stage-in-review',
  'pr-open': 'border-l-stage-pr-open',
  merged: 'border-l-stage-merged',
};

const STAGE_TEXT: Record<BoardTicket['stage'], string> = {
  planning: 'text-stage-planning',
  ready: 'text-stage-ready',
  implementing: 'text-stage-implementing',
  'in-review': 'text-stage-in-review',
  'pr-open': 'text-stage-pr-open',
  merged: 'text-stage-merged',
};

const GRADE_TEXT: Record<string, string> = { clean: 'text-success', assisted: 'text-warning', failed: 'text-destructive' };

/** A Grade in its own colour: clean green, assisted amber, failed red. */
export function GradeText({ grade, className }: { grade: string | null; className?: string }) {
  return <span className={cn(grade === null ? 'text-muted-foreground' : GRADE_TEXT[grade], className)}>{grade ?? 'ungraded'}</span>;
}

/**
 * How far along the six-stage flow a Ticket is: one segment per stage, with completed stages filled,
 * the current stage wide and the rest empty, beside the current stage's name. One meter reads the
 * same on every card and replaces the per-stage chips that used to name the same thing.
 */
export function StageMeter({ stage, className }: { stage: BoardTicket['stage']; className?: string }) {
  const at = TICKET_STAGES.indexOf(stage);
  return (
    <div
      role="progressbar"
      aria-label="Ticket stage"
      aria-valuemin={1}
      aria-valuemax={TICKET_STAGES.length}
      aria-valuenow={at + 1}
      aria-valuetext={`${at + 1} of ${TICKET_STAGES.length}: ${STAGE_LABELS[stage]}`}
      data-stage-meter={stage}
      className={cn('flex min-w-0 items-center gap-2', className)}
    >
      <span aria-hidden="true" className="flex items-center gap-1">
        {TICKET_STAGES.map((step, index) => (
          <span
            key={step}
            title={STAGE_LABELS[step]}
            className={cn(
              'h-1.5 rounded-full transition-colors',
              index === at ? `w-6 ${STAGE_BG[step]}` : index < at ? `w-3 ${STAGE_BG[step]} opacity-60` : 'w-3 bg-muted-foreground/20',
            )}
          />
        ))}
      </span>
      <span className={cn('whitespace-nowrap text-xs font-medium', STAGE_TEXT[stage])}>{STAGE_LABELS[stage]}</span>
    </div>
  );
}
