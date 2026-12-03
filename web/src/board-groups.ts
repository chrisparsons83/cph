import { bySubIssueOrder } from '../../src/sub-issue-order.ts';
import type { BoardCard, BoardChild, BoardContainer, BoardTicket } from './api.ts';

/** One entry in a group: a Ticket's full card, or a Wayfinder ticket's slim row. */
export type GroupEntry = { kind: 'card'; ticket: BoardCard } | { kind: 'row'; child: BoardChild };

/** One map's or spec's children, or the Other Tickets with no container shown. */
export interface BoardGroup {
  /** Null for Other Tickets. */
  container: BoardContainer | null;
  /** A container's Frontier first, then the rest, each part in its sub-issue order; Other Tickets in board order alone. */
  entries: GroupEntry[];
}

/** Whether a child can be started now: open, every blocker closed, no Planning session open, and for a Ticket, Ready. */
export function onFrontier(entry: GroupEntry): boolean {
  if (entry.kind === 'row') return entry.child.blockers.allClosed && entry.child.session === null;
  const { ticket } = entry;
  return !ticket.wayfinder && ticket.stage === 'ready' && ticket.blockers.allClosed && ticket.session === null;
}

/** Whether a child waits on an open blocker: a Wayfinder ticket, or a Ticket not yet in Build. */
export function isBlocked(entry: GroupEntry): boolean {
  if (entry.kind === 'row') return !entry.child.blockers.allClosed;
  const { stage, blockers } = entry.ticket;
  return (stage === 'planning' || stage === 'ready') && !blockers.allClosed;
}

/** Whether a card is a Ticket the rail counts, not a Wayfinder ticket with no shown map. */
export function countsAsTicket(ticket: BoardCard): boolean {
  return !ticket.wayfinder;
}

/** Whether a card shows with the rail on `stage`: All hides Merged, a Ticket stage hides Wayfinder tickets. */
export function inRail(ticket: BoardCard, stage: BoardTicket['stage'] | null): boolean {
  return stage === null ? ticket.stage !== 'merged' : countsAsTicket(ticket) && ticket.stage === stage;
}

/**
 * The board's groups: each open map or spec as the server ordered them, then Other Tickets. Each
 * Ticket is in exactly one group. Narrowed to a stage, a group with no Ticket in it is left out;
 * under All, every container keeps its header.
 */
export function boardGroups(
  tickets: readonly BoardCard[],
  containers: readonly BoardContainer[],
  stage: BoardTicket['stage'] | null,
): BoardGroup[] {
  const shown = tickets.filter((ticket) => inRail(ticket, stage));
  const group = (container: BoardContainer | null): BoardGroup => {
    const cards: GroupEntry[] = shown
      .filter((ticket) => ticket.container === (container?.number ?? null))
      .map((ticket) => ({ kind: 'card', ticket }));
    const rows: GroupEntry[] = container === null || stage !== null ? [] : container.children.map((child) => ({ kind: 'row', child }));
    // The Frontier is a container's children, so Other Tickets keep the board's order.
    if (container === null) return { container, entries: cards };
    const order = bySubIssueOrder(container.subIssues);
    const entries = [...rows, ...cards].sort((left, right) => order(issueOf(left), issueOf(right)));
    return { container, entries: [...entries.filter(onFrontier), ...entries.filter((entry) => !onFrontier(entry))] };
  };
  const groups = [...containers.map(group), group(null)];
  return groups.filter((entry) =>
    entry.container === null || stage !== null ? entry.entries.some((item) => item.kind === 'card') : true,
  );
}

function issueOf(entry: GroupEntry): number {
  return entry.kind === 'card' ? entry.ticket.issue : entry.child.number;
}
