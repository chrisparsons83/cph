import type { GraderLine, PlanningLine, ReportModel, UsageLine } from './report.js';
import { plural } from './text.js';

/**
 * How the report reads, shared by `cph report` and the page's Report view so the two can't drift.
 * Pure, with no Node imports, so the browser bundle can take it.
 */

export const DEFAULT_WINDOW_DAYS = 7;

/** A report window in days from `--days` or `?days=`: the default when absent, null when not a positive number. */
export function parseWindowDays(value: string | null | undefined): number | null {
  if (value === null || value === undefined) {
    return DEFAULT_WINDOW_DAYS;
  }
  const days = Number(value);
  return Number.isFinite(days) && days > 0 ? days : null;
}

export const usd = (value: number): string => `$${value.toFixed(2)}`;
export const notional = (value: number): string => `~$${value.toFixed(2)}`;
export const quotaCell = (pct: number | null): string => (pct === null ? '-' : `${pct.toFixed(1)}%`);
/** Heads every 7d quota figure; the `~` says it is the Quota estimate wherever one could be made. */
export const QUOTA_LABEL = '~7d quota';

/** Printed under the Tier table: the two kinds of dollar are never added together. */
export const DOLLARS_NOTE =
  "DeepSeek $ uses peak and off-peak rates (Chinese public holidays are priced as peak, which can overstate); ~notional $ is Claude's own estimate, not money, and is never added to it.";

/** The Grader line; its spend is shown here alone and never counted toward a Ticket's cost. */
export function graderText(grader: GraderLine, priceTable: ReportModel['priceTable']): string {
  const agreement =
    grader.agreementRate === null
      ? 'nothing to compare yet'
      : `agreed on ${grader.agreed} of ${grader.compared} (${Math.round(grader.agreementRate * 100)}%)`;
  return `Grader: ${agreement} · ${plural(grader.runs, 'run')} · ${QUOTA_LABEL} ${quotaCell(grader.sevenDayPct)} · ${notional(grader.notionalCostUSD)} notional · price table v${priceTable.version} (checked ${priceTable.checkedOn})`;
}

/** The Planning line: what Planning sessions cost, kept apart from every Attempt figure. */
export function planningText(planning: PlanningLine): string {
  const kinds =
    Object.entries(planning.byKind)
      .filter(([, count]) => count > 0)
      .map(([kind, count]) => `${count} ${kind}`)
      .join(', ') || 'none';
  return `Planning: ${plural(planning.sessions, 'session')} (${kinds}) · ${usageText(planning)}`;
}

/** The Retros line: what Retro sessions cost, kept apart from Planning and from every Ticket. */
export function retrosText(retros: UsageLine): string {
  return `Retros: ${plural(retros.sessions, 'session')} · ${usageText(retros)}`;
}

/** The Walkthroughs line: what reviewing Outside PRs cost, kept apart from Planning and from every Ticket. */
export function walkthroughsText(walkthroughs: UsageLine): string {
  return `Walkthroughs: ${plural(walkthroughs.sessions, 'session')} · ${usageText(walkthroughs)}`;
}

function usageText(line: UsageLine): string {
  return `${line.tokens.toLocaleString('en-US')} tokens · ${QUOTA_LABEL} ${quotaCell(line.sevenDayPct)} · ${notional(line.notionalCostUSD)} notional`;
}
