import { parseArgs } from 'node:util';

import { END_REASONS } from './attempt.js';
import { sweep } from './collector.js';
import { configFromEnv, type Config, type Route } from './config.js';
import type { CommandContext } from './end-commands.js';
import { CphError } from './errors.js';
import { project, type ProjectedAttempt, type Projection } from './projection.js';
import { EventStore } from './store.js';
import type { ReviewResult } from './transcripts.js';

export const DEFAULT_WINDOW_DAYS = 7;

export interface TierRow {
  /** The Tier name, or the Route (`harness model effort`) for an Off-Ladder row. */
  name: string;
  attempts: number;
  /** How many of those Attempts arrived by Escalation. */
  viaEscalation: number;
  /** Grade v1 counts; Attempts that can't be graded yet are in none of them. */
  clean: number;
  assisted: number;
  failed: number;
  done: number;
  escalated: number;
  abandoned: number;
  open: number;
  unmarked: number;
  overrides: number;
  /**
   * Percentage points of the 7d quota the row's Attempts used, summed over those that were
   * measured. Other sessions spend the same quota, so it can overstate; null with none measured.
   */
  sevenDayPct: number | null;
  /** How many Attempts the 7d quota figure covers. */
  sevenDayMeasured: number;
}

export interface NeedsYouItem {
  /** `unmarked`: ended with no end reason. `review`: done, not Settled and with no Review. */
  reason: 'unmarked' | 'review';
  attempt: string;
  ticket: string;
  tier: string | null;
  /** Ended by closing the tab; otherwise the end menu was left without a reason. Always false for `review`. */
  closedTab: boolean;
  endedAt: string;
  command: string;
}

/** What Reviews found, for the Attempts that started on one Tier. */
export interface ReviewResultRow {
  /** The Attempt's Tier, or its Route for an Off-Ladder Attempt. */
  name: string;
  /** Attempts with a Review, however it went. */
  reviewed: number;
  /** Of those, the Reviews whose transcript gave a Review result; the averages are over these. */
  withResult: number;
  avgFixed: number | null;
  avgJudgementCalls: number | null;
  /** Averaged only over the results that recorded `applied`. */
  avgApplied: number | null;
}

/** Review Grades for the Reviews that ran on one Tier. */
export interface ReviewGradeRow {
  /** The Review's Tier. */
  name: string;
  reviews: number;
  clean: number;
  assisted: number;
  failed: number;
  /** Reviews that can't be graded yet, or whose snapshot can't be trusted. */
  ungraded: number;
  overrides: number;
}

export interface ReportModel {
  window: { days: number; from: string; to: string };
  ladderVersion: number;
  /**
   * Attempts ended with no end reason (mostly closed tabs) and not yet marked, then done
   * Attempts with no Review yet, whenever they started.
   */
  needsYou: NeedsYouItem[];
  /** Ladder order, then any Tier seen in the window that the current Ladder no longer has. */
  tiers: TierRow[];
  offLadder: TierRow[];
  /** Attempts started in the window, by the Attempt's Tier. Only Tiers with a Review. */
  reviewResults: ReviewResultRow[];
  /** Reviews started in the window, by the Review's Tier. Only Tiers with a Review. */
  reviewGrades: ReviewGradeRow[];
}

/** Builds the report model from a projection. Tier rows count Attempts started inside the window. */
export function buildReport(projection: Projection, config: Config, now: Date, days: number): ReportModel {
  const from = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const inWindow = projection.attempts.filter((attempt) => {
    const started = Date.parse(attempt.started.ts);
    return started >= from.getTime() && started <= now.getTime();
  });

  const tierRows = new Map<string, TierRow>(config.ladder.map((tier) => [tier.name, emptyRow(tier.name)]));
  const offLadderRows = new Map<string, TierRow>();
  for (const attempt of inWindow) {
    const rows = attempt.offLadder ? offLadderRows : tierRows;
    const name = rowName(attempt);
    let row = rows.get(name);
    if (row === undefined) {
      row = emptyRow(name);
      rows.set(name, row);
    }
    count(row, attempt);
  }

  const needsYou: NeedsYouItem[] = [
    ...projection.attempts
      .filter((attempt) => attempt.unmarked)
      .map((attempt) => ({
        reason: 'unmarked' as const,
        attempt: attempt.id,
        ticket: attempt.ticket,
        tier: attempt.tier,
        closedTab: attempt.closedTab,
        endedAt: attempt.ended?.ts ?? '',
        command: `cph mark ${attempt.id} --reason <${END_REASONS.join('|')}>`,
      })),
    ...projection.attempts
      .filter((attempt) => attempt.reviewable)
      .map((attempt) => ({
        reason: 'review' as const,
        attempt: attempt.id,
        ticket: attempt.ticket,
        tier: attempt.tier,
        closedTab: false,
        endedAt: attempt.ended?.ts ?? '',
        command: 'cph ui',
      })),
  ];

  return {
    window: { days, from: from.toISOString(), to: now.toISOString() },
    ladderVersion: config.version,
    needsYou,
    tiers: [...tierRows.values()],
    offLadder: [...offLadderRows.values()],
    reviewResults: reviewResultRows(inWindow, config),
    reviewGrades: reviewGradeRows(projection, config, from, now),
  };
}

/** Attempts with a Review, grouped by the Attempt's Tier, in Ladder order. */
function reviewResultRows(attempts: readonly ProjectedAttempt[], config: Config): ReviewResultRow[] {
  const groups = new Map<string, { reviewed: number; results: ReviewResult[] }>();
  for (const attempt of attempts) {
    if (attempt.review === null) continue;
    const name = rowName(attempt);
    const group = groups.get(name) ?? { reviewed: 0, results: [] };
    group.reviewed += 1;
    if (attempt.review.reviewResult !== null) group.results.push(attempt.review.reviewResult);
    groups.set(name, group);
  }
  return inLadderOrder(groups, config).map(([name, group]) => ({
    name,
    reviewed: group.reviewed,
    withResult: group.results.length,
    avgFixed: average(group.results.map((result) => result.fixed)),
    avgJudgementCalls: average(group.results.map((result) => result.judgementCalls)),
    avgApplied: average(group.results.flatMap((result) => (result.applied === null ? [] : [result.applied]))),
  }));
}

/** Reviews started in the window, grouped by the Review's Tier, in Ladder order. */
function reviewGradeRows(projection: Projection, config: Config, from: Date, now: Date): ReviewGradeRow[] {
  const groups = new Map<string, ReviewGradeRow>();
  for (const review of projection.reviews) {
    const started = Date.parse(review.started.ts);
    if (started < from.getTime() || started > now.getTime()) continue;
    const name = review.tier ?? routeName(review.route);
    const row = groups.get(name) ?? { name, reviews: 0, clean: 0, assisted: 0, failed: 0, ungraded: 0, overrides: 0 };
    row.reviews += 1;
    row[review.grade ?? 'ungraded'] += 1;
    if (review.override) row.overrides += 1;
    groups.set(name, row);
  }
  return inLadderOrder(groups, config).map(([, row]) => row);
}

/** The Ladder's Tiers first, in order, then any other name in the order it was first seen. */
function inLadderOrder<T>(groups: Map<string, T>, config: Config): Array<[string, T]> {
  const ladder = config.ladder.map((tier) => tier.name);
  return [
    ...ladder.filter((name) => groups.has(name)).map((name): [string, T] => [name, groups.get(name)!]),
    ...[...groups].filter(([name]) => !ladder.includes(name)),
  ];
}

function oneDecimal(value: number | null): string {
  return value === null ? '-' : value.toFixed(1);
}

function average(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

const COLUMNS: ReadonlyArray<[keyof Omit<TierRow, 'name' | 'sevenDayPct' | 'sevenDayMeasured'>, string]> = [
  ['attempts', 'Attempts'],
  ['viaEscalation', 'via Esc'],
  ['clean', 'clean'],
  ['assisted', 'assisted'],
  ['failed', 'failed'],
  ['done', 'done'],
  ['escalated', 'escalated'],
  ['abandoned', 'abandoned'],
  ['open', 'open'],
  ['unmarked', 'unmarked'],
  ['overrides', 'Override'],
];

const QUOTA_LABEL = '7d quota';

export function renderReport(report: ReportModel): string {
  const lines: string[] = [];
  lines.push(
    `cph report: last ${report.window.days} days (${day(report.window.from)} to ${day(report.window.to)}) · Ladder v${report.ladderVersion}`,
    '',
  );

  const unmarked = report.needsYou.filter((item) => item.reason === 'unmarked');
  const unreviewed = report.needsYou.filter((item) => item.reason === 'review');
  if (report.needsYou.length === 0) {
    lines.push('Needs you: nothing');
  }
  if (unmarked.length > 0) {
    lines.push('Needs you (ended with no end reason):');
    for (const item of unmarked) {
      const how = item.closedTab ? 'tab closed' : 'end menu skipped';
      lines.push(`  ${item.attempt}  ${item.ticket}  ${item.tier ?? 'Off-Ladder'}  ${how} ${day(item.endedAt)}`);
      lines.push(`    ${item.command}`);
    }
  }
  if (unreviewed.length > 0) {
    lines.push('Needs you (done, no Review yet; start one from the page with `cph ui`):');
    for (const item of unreviewed) {
      lines.push(`  ${item.attempt}  ${item.ticket}  ${item.tier ?? 'Off-Ladder'}  no Review, done ${day(item.endedAt)}`);
    }
  }
  lines.push('');

  const rows = [...report.tiers, ...report.offLadder];
  const nameWidth = Math.max('Tier'.length, ...rows.map((row) => row.name.length));
  const labels = [...COLUMNS.map(([, label]) => label), QUOTA_LABEL];
  const format = (name: string, cells: string[]): string =>
    [name.padEnd(nameWidth), ...cells.map((cell, index) => cell.padStart(labels[index]!.length))]
      .join('  ')
      .trimEnd();
  const header = format('Tier', labels);
  const body = (row: TierRow): string =>
    format(row.name, [...COLUMNS.map(([key]) => String(row[key])), row.sevenDayPct === null ? '-' : `${row.sevenDayPct.toFixed(1)}%`]);

  lines.push(header, ...report.tiers.map(body));
  if (report.offLadder.length > 0) {
    lines.push('-'.repeat(header.length), ...report.offLadder.map(body));
  }

  if (report.reviewResults.length > 0) {
    lines.push(
      '',
      "Review results by the Attempt's Tier",
      ...table(
        ['Tier', 'Reviewed', 'w/ result', 'avg fixed', 'avg judgement', 'avg applied'],
        report.reviewResults.map((row) => [
          row.name,
          String(row.reviewed),
          String(row.withResult),
          oneDecimal(row.avgFixed),
          oneDecimal(row.avgJudgementCalls),
          oneDecimal(row.avgApplied),
        ]),
      ),
    );
  }
  if (report.reviewGrades.length > 0) {
    lines.push(
      '',
      "Review Grades by the Review's Tier",
      ...table(
        ['Tier', 'Reviews', 'clean', 'assisted', 'failed', 'ungraded', 'Override'],
        report.reviewGrades.map((row) => [
          row.name,
          ...[row.reviews, row.clean, row.assisted, row.failed, row.ungraded, row.overrides].map(String),
        ]),
      ),
    );
  }
  return `${lines.join('\n')}\n`;
}

/** Left-aligned first column, right-aligned numbers, as the Tier table lays out. */
function table(header: string[], rows: string[][]): string[] {
  const widths = header.map((label, column) => Math.max(label.length, ...rows.map((row) => row[column]!.length)));
  const format = (cells: string[]): string =>
    cells
      .map((cell, column) => (column === 0 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!)))
      .join('  ')
      .trimEnd();
  return [format(header), ...rows.map(format)];
}

/** `cph report [--json] [--days N]`. */
export function runReport(args: string[], context: CommandContext): number {
  const { values } = parseArgs({
    args,
    strict: true,
    options: { json: { type: 'boolean' }, days: { type: 'string' } },
  });
  const days = values.days === undefined ? DEFAULT_WINDOW_DAYS : Number(values.days);
  if (!Number.isFinite(days) || days <= 0) {
    throw new CphError(`--days must be a positive number, not "${String(values.days)}"`);
  }

  const config = configFromEnv(context.env);
  const store = new EventStore({ env: context.env });
  // What the report shows is never staler than the transcripts on disk.
  sweep(store, context.env);
  const projection = project(store.readEvents());
  const report = buildReport(projection, config, new Date(), days);
  context.stdout.write(values.json ? `${JSON.stringify(report)}\n` : renderReport(report));
  return 0;
}

function emptyRow(name: string): TierRow {
  return { name, attempts: 0, viaEscalation: 0, clean: 0, assisted: 0, failed: 0, done: 0, escalated: 0, abandoned: 0, open: 0, unmarked: 0, overrides: 0, sevenDayPct: null, sevenDayMeasured: 0 };
}

function count(row: TierRow, attempt: ProjectedAttempt): void {
  row.attempts += 1;
  if (attempt.viaEscalation) row.viaEscalation += 1;
  if (attempt.grade !== null) row[attempt.grade] += 1;
  if (attempt.endReason !== null) row[attempt.endReason] += 1;
  if (attempt.open) row.open += 1;
  if (attempt.unmarked) row.unmarked += 1;
  if (attempt.override) row.overrides += 1;
  const used = sevenDayUsed(attempt);
  if (used !== null) {
    row.sevenDayPct = (row.sevenDayPct ?? 0) + used;
    row.sevenDayMeasured += 1;
  }
}

/** The 7d quota points an Attempt used, from its newest snapshot; null when unmeasured or its window reset. */
function sevenDayUsed(attempt: ProjectedAttempt): number | null {
  const quota = attempt.observed?.['quota'];
  const window = typeof quota === 'object' && quota !== null ? (quota as { sevenDay?: unknown }).sevenDay : null;
  if (typeof window !== 'object' || window === null) return null;
  const { startPct, endPct, rolledOver } = window as { startPct?: unknown; endPct?: unknown; rolledOver?: unknown };
  if (rolledOver === true || typeof startPct !== 'number' || typeof endPct !== 'number') return null;
  return Math.max(0, endPct - startPct);
}

function routeName({ harness, model, effort }: Route): string {
  return `${harness} ${model} ${effort}`;
}

/** The Tier an Attempt's row is under, or its Route when it ran Off-Ladder. */
function rowName(attempt: ProjectedAttempt): string {
  return attempt.tier === null || attempt.offLadder ? routeName(attempt.route) : attempt.tier;
}

function day(iso: string): string {
  return iso.slice(0, 10);
}
