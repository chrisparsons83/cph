import { parseArgs } from 'node:util';

import { END_REASONS } from './attempt.js';
import { sweep } from './collector.js';
import { DEFAULT_CONFIG_PATH, loadConfig, type Config } from './config.js';
import type { CommandContext } from './end-commands.js';
import { CphError } from './errors.js';
import { project, type ProjectedAttempt, type Projection } from './projection.js';
import { EventStore } from './store.js';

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
}

export interface NeedsYouItem {
  attempt: string;
  ticket: string;
  tier: string | null;
  /** Ended by closing the tab; otherwise the end menu was left without a reason. */
  closedTab: boolean;
  endedAt: string;
  command: string;
}

export interface ReportModel {
  window: { days: number; from: string; to: string };
  ladderVersion: number;
  /** Attempts ended with no end reason (mostly closed tabs) and not yet marked, whenever they started. */
  needsYou: NeedsYouItem[];
  /** Ladder order, then any Tier seen in the window that the current Ladder no longer has. */
  tiers: TierRow[];
  offLadder: TierRow[];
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
    const name = attempt.tier === null || attempt.offLadder ? routeName(attempt) : attempt.tier;
    let row = rows.get(name);
    if (row === undefined) {
      row = emptyRow(name);
      rows.set(name, row);
    }
    count(row, attempt);
  }

  const needsYou = projection.attempts
    .filter((attempt) => attempt.unmarked)
    .map((attempt) => ({
      attempt: attempt.id,
      ticket: attempt.ticket,
      tier: attempt.tier,
      closedTab: attempt.closedTab,
      endedAt: attempt.ended?.ts ?? '',
      command: `cph mark ${attempt.id} --reason <${END_REASONS.join('|')}>`,
    }));

  return {
    window: { days, from: from.toISOString(), to: now.toISOString() },
    ladderVersion: config.version,
    needsYou,
    tiers: [...tierRows.values()],
    offLadder: [...offLadderRows.values()],
  };
}

const COLUMNS: ReadonlyArray<[keyof Omit<TierRow, 'name'>, string]> = [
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

export function renderReport(report: ReportModel): string {
  const lines: string[] = [];
  lines.push(
    `cph report: last ${report.window.days} days (${day(report.window.from)} to ${day(report.window.to)}) · Ladder v${report.ladderVersion}`,
    '',
  );

  if (report.needsYou.length === 0) {
    lines.push('Needs you: nothing');
  } else {
    lines.push('Needs you (ended with no end reason):');
    for (const item of report.needsYou) {
      const how = item.closedTab ? 'tab closed' : 'end menu skipped';
      lines.push(`  ${item.attempt}  ${item.ticket}  ${item.tier ?? 'Off-Ladder'}  ${how} ${day(item.endedAt)}`);
      lines.push(`    ${item.command}`);
    }
  }
  lines.push('');

  const rows = [...report.tiers, ...report.offLadder];
  const nameWidth = Math.max('Tier'.length, ...rows.map((row) => row.name.length));
  const format = (name: string, cells: string[]): string =>
    [name.padEnd(nameWidth), ...cells.map((cell, index) => cell.padStart(COLUMNS[index]![1].length))]
      .join('  ')
      .trimEnd();
  const header = format('Tier', COLUMNS.map(([, label]) => label));
  const body = (row: TierRow): string => format(row.name, COLUMNS.map(([key]) => String(row[key])));

  lines.push(header, ...report.tiers.map(body));
  if (report.offLadder.length > 0) {
    lines.push('-'.repeat(header.length), ...report.offLadder.map(body));
  }
  return `${lines.join('\n')}\n`;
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

  const config = loadConfig(context.env['CPH_CONFIG'] || DEFAULT_CONFIG_PATH);
  const store = new EventStore({ env: context.env });
  // What the report shows is never staler than the transcripts on disk.
  sweep(store, context.env);
  const projection = project(store.readEvents());
  const report = buildReport(projection, config, new Date(), days);
  context.stdout.write(values.json ? `${JSON.stringify(report)}\n` : renderReport(report));
  return 0;
}

function emptyRow(name: string): TierRow {
  return { name, attempts: 0, viaEscalation: 0, clean: 0, assisted: 0, failed: 0, done: 0, escalated: 0, abandoned: 0, open: 0, unmarked: 0, overrides: 0 };
}

function count(row: TierRow, attempt: ProjectedAttempt): void {
  row.attempts += 1;
  if (attempt.viaEscalation) row.viaEscalation += 1;
  if (attempt.grade !== null) row[attempt.grade] += 1;
  if (attempt.endReason !== null) row[attempt.endReason] += 1;
  if (attempt.open) row.open += 1;
  if (attempt.unmarked) row.unmarked += 1;
  if (attempt.override) row.overrides += 1;
}

function routeName(attempt: ProjectedAttempt): string {
  const { harness, model, effort } = attempt.route;
  return `${harness} ${model} ${effort}`;
}

function day(iso: string): string {
  return iso.slice(0, 10);
}
