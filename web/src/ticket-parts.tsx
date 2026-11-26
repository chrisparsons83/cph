import type { BoardTicket, LastOutcome, PlanningButton, PlanningKind } from './api.ts';
import { Badge } from './components/ui/badge.tsx';
import { Button } from './components/ui/button.tsx';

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
        <Badge key={step.attempt}>{step.grade === null ? step.rowName : `${step.rowName} ${step.grade}`}</Badge>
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

/** The one action a Plan button starts: Triage, Grill this issue or Send to wayfinder. */
export interface PlanAction {
  button: Extract<PlanningButton, 'triage' | 'grill-issue' | 'wayfinder'>;
  issue: number;
}

/**
 * The Plan menu for one Ticket: Triage, Grill this issue and Send to wayfinder. While a Planning
 * session is open for the Ticket every action is disabled and the session's kind is shown, so a
 * second session cannot be started from either surface.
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
  const action = (button: PlanAction['button'], label: string, primary = false) => (
    <Button
      type="button"
      variant={primary ? 'default' : 'outline'}
      size="sm"
      aria-label={`${label} #${issue}`}
      disabled={blocked}
      onClick={() => onPlan({ button, issue })}
    >
      {label}
    </Button>
  );
  return (
    <div className="actions" role="group" aria-label={`Plan #${issue}`} aria-disabled={blocked}>
      {action('triage', 'Triage', true)}
      {action('grill-issue', 'Grill this issue')}
      {action('wayfinder', 'Send to wayfinder')}
      <SessionNote session={session} />
    </div>
  );
}
