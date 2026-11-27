import { parseArgs } from 'node:util';

import { END_REASONS } from './attempt.js';
import { sweep } from './collector.js';
import { configFromEnv, type Config } from './config.js';
import { addCost, addCostInto, emptyCost, type Cost } from './cost.js';
import type { CommandContext } from './end-commands.js';
import { CphError } from './errors.js';
import {
  gradeDispute,
  isRetroCandidate,
  needsGrading,
  project,
  routeName,
  rowName,
  transcriptsOf,
  type CostBreakdown,
  type Grade,
  type ProjectedAttempt,
  type Projection,
  type WinningAttempt,
} from './projection.js';
import { DEEPSEEK_PRICES } from './pricing.js';
import { sevenDayUsedPct } from './quota.js';
import { isWayfinderMap, readIssuesByNumber, type Issue } from './issues.js';
import { EventStore } from './store.js';
import { plural } from './text.js';
import { PLANNING_KINDS, type PlanningKind } from './pending.js';
import {
  DOLLARS_NOTE,
  graderText,
  notional,
  parseWindowDays,
  planningText,
  quotaCell,
  usd,
} from './report-format.js';
import { isSize, isUnscored, type Size } from './router.js';
import { bucketsOf, type ReviewResult } from './transcripts.js';


/** The outcome counts a Tier row shows, beside the cost parts it also is. */
interface TierCounts {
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

export interface TierRow extends TierCounts, Cost {
  /** The Tier name, or the Route (`harness model effort`) for an Off-Ladder row. */
  name: string;
  /**
   * The resolved model ID the row's Attempts ran on, as their transcripts recorded it; a Tier
   * gets one row per model. Null for a row with no Attempts, or whose Attempts counted no tokens.
   */
  model: string | null;
}

/** A Ticket's score as its first Attempt's Router recorded it; Unscored unless both are present. */
export interface ScoreSummary {
  size: Size | null;
  verifiable: boolean | null;
  unscored: boolean;
}

/** One Attempt on a Ticket's way through the Ladder. */
export interface TicketStep {
  attempt: string;
  /** The row it counts under: its Tier, or its Route when it ran Off-Ladder. */
  rowName: string;
  grade: Grade | null;
}

/** One Ticket's cost over all its Attempts, with the winning Attempt's cost beside it. */
export interface TicketCostRow {
  ticket: string;
  /** The Ticket's title as its newest Attempt recorded it, or null when the log predates that field. */
  title: string | null;
  score: ScoreSummary;
  /** Every Attempt on the Ticket, in the order they started. */
  path: TicketStep[];
  attempts: number;
  /** The Ticket's total over Planning, Attempts and Reviews, whenever each part ran. */
  cost: Cost;
  /** The same cost broken down by part. */
  parts: CostBreakdown;
  /** The winning Attempt, with the row it ran on; null while none has ended as done. */
  winning: (WinningAttempt & { rowName: string }) | null;
}

/** Where one session's issue sits: a Wayfinder map, or a Wayfinder ticket under one. */
export interface MapRef {
  /** `owner/repo#N` of the map. */
  map: string;
  title: string | null;
}

/** What one Wayfinder map's Planning sessions cost. It is never part of a Ticket's cost. */
export interface MapCostRow {
  /** `owner/repo#N` of the map. */
  map: string;
  title: string | null;
  /** Every Planning session keyed to the map or one of its Wayfinder tickets, whenever it ran. */
  sessions: number;
  cost: Cost;
}

/** One item the page must ask me to act on, because the log can't settle it on its own. */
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

/** Review Grades for the Reviews that ran on one Tier, with what those Reviews cost. */
export interface ReviewGradeRow extends Cost {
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

/** An Attempt whose Grade v1 and Grader verdict differ: evidence for revising Grade v1. */
export interface Disagreement {
  attempt: string;
  ticket: string;
  tier: string | null;
  grade: Grade;
  graderGrade: Grade;
  graderReason: string;
}

/** An Attempt with environment Blame, mine or inferred: a session worth a `/retro`. */
export interface RetroCandidate {
  attempt: string;
  ticket: string;
  tier: string | null;
  /** The Blame is the grader's, because I gave none. */
  inferred: boolean;
  graderReason: string | null;
  /** Where the Attempt's transcripts were, as last collected. */
  transcripts: string[];
}

/** How far the grader can be trusted, and what it cost. Its spend is never part of a Ticket's cost. */
export interface GraderLine {
  /** Attempts started in the window with both a Grade v1 and a Grader verdict. */
  compared: number;
  agreed: number;
  agreementRate: number | null;
  /** Grader runs in the window. */
  runs: number;
  notionalCostUSD: number;
  /** 7d quota points the runs used, summed over those measured; null with none measured. */
  sevenDayPct: number | null;
}

/** What Planning cost: Planning sessions started in the window. They are never graded. */
export interface PlanningLine {
  sessions: number;
  byKind: Record<PlanningKind, number>;
  /** Every token the sessions' snapshots counted: input (missed and cached), cache writes and output. */
  tokens: number;
  notionalCostUSD: number;
  /** 7d quota points the sessions used, summed over those measured; null with none measured. */
  sevenDayPct: number | null;
}

export interface ReportModel {
  window: { days: number; from: string; to: string };
  ladderVersion: number;
  /** The DeepSeek price table the dollars were priced from. */
  priceTable: { version: number; checkedOn: string };
  /**
   * Attempts ended with no end reason (mostly closed tabs) and not yet marked, then done
   * Attempts with no Review yet, whenever they started.
   */
  needsYou: NeedsYouItem[];
  /** Part of Needs you: Attempts started in the window whose Grade v1 the grader disputes. */
  disagreements: Disagreement[];
  /** Part of Needs you: Attempts started in the window with environment Blame. */
  retroCandidates: RetroCandidate[];
  /** Part of Needs you: gradable Attempts with a transcript and no verdict at the current prompt version, whenever they started. */
  ungraded: number;
  grader: GraderLine;
  planning: PlanningLine;
  /**
   * Ladder order, then any Tier seen in the window that the current Ladder no longer has. A Tier
   * has a row per resolved model ID, or one empty row when it had no Attempts.
   */
  tiers: TierRow[];
  offLadder: TierRow[];
  /** Tickets with an Attempt started in the window, in the order they started; each costs all its parts. */
  tickets: TicketCostRow[];
  /** Wayfinder maps with a Planning session started in the window, each costing all its sessions. */
  maps: MapCostRow[];
  /** Attempts started in the window, by the Attempt's Tier. Only Tiers with a Review. */
  reviewResults: ReviewResultRow[];
  /** Reviews started in the window, by the Review's Tier. Only Tiers with a Review. */
  reviewGrades: ReviewGradeRow[];
}

/** Builds the report model from a projection. Tier rows count Attempts started inside the window. */
export function buildReport(
  projection: Projection,
  config: Config,
  now: Date,
  days: number,
  maps: ReadonlyMap<string, MapRef> = new Map(),
): ReportModel {
  const from = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const inWindow = projection.attempts.filter((attempt) => {
    const started = Date.parse(attempt.started.ts);
    return started >= from.getTime() && started <= now.getTime();
  });

  const tierRows: RowGroups = new Map(config.ladder.map((tier) => [tier.name, new Map()]));
  const offLadderRows: RowGroups = new Map();
  for (const attempt of inWindow) {
    const groups = attempt.offLadder ? offLadderRows : tierRows;
    const name = rowName(attempt);
    const byModel = groups.get(name) ?? new Map<string | null, TierRow>();
    groups.set(name, byModel);
    let row = byModel.get(attempt.resolvedModel);
    if (row === undefined) {
      row = emptyRow(name, attempt.resolvedModel);
      byModel.set(attempt.resolvedModel, row);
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
    priceTable: { version: DEEPSEEK_PRICES.version, checkedOn: DEEPSEEK_PRICES.checkedOn },
    needsYou,
    disagreements: inWindow.flatMap((attempt) => {
      const dispute = gradeDispute(attempt);
      return dispute === null
        ? []
        : [{ attempt: attempt.id, ticket: attempt.ticket, tier: attempt.tier, grade: dispute.grade, graderGrade: dispute.verdict.grade, graderReason: dispute.verdict.reason }];
    }),
    retroCandidates: inWindow
      .filter(isRetroCandidate)
      .map((attempt) => ({
        attempt: attempt.id,
        ticket: attempt.ticket,
        tier: attempt.tier,
        inferred: attempt.effectiveBlame.inferred,
        graderReason: attempt.verdict?.reason ?? null,
        transcripts: transcriptsOf(attempt).map((file) => file.path),
      })),
    // Only what `cph grade` can grade: an Attempt with no transcript would never clear.
    ungraded: projection.attempts.filter((attempt) => needsGrading(attempt) && transcriptsOf(attempt).length > 0).length,
    grader: graderLine(projection, inWindow, from, now),
    planning: planningLine(projection, from, now),
    tiers: flattenRows(tierRows),
    offLadder: flattenRows(offLadderRows),
    tickets: ticketCostRows(projection, inWindow, maps),
    maps: mapCostRows(projection, maps, from, now),
    reviewResults: reviewResultRows(inWindow, config),
    reviewGrades: reviewGradeRows(projection, config, from, now),
  };
}

/** A Tier's rows by resolved model; a null model means none was resolved. */
type RowGroups = Map<string, Map<string | null, TierRow>>;

/** In group order, each group's rows by model name with the unresolved row last; an empty group is one empty row. */
function flattenRows(groups: RowGroups): TierRow[] {
  return [...groups].flatMap(([name, byModel]) =>
    byModel.size === 0
      ? [emptyRow(name, null)]
      : [...byModel.values()].sort((a, b) => (a.model === null ? 1 : b.model === null ? -1 : a.model.localeCompare(b.model))),
  );
}

/**
 * Tickets with an Attempt started in the window, each costing all its parts. An issue that is a
 * Wayfinder map or sits under one has its Planning sessions in Map cost, so never here too.
 */
function ticketCostRows(
  projection: Projection,
  inWindow: readonly ProjectedAttempt[],
  maps: ReadonlyMap<string, MapRef>,
): TicketCostRow[] {
  const attempts = new Map(projection.attempts.map((attempt) => [attempt.id, attempt]));
  const inWindowTickets = new Set(inWindow.map((attempt) => attempt.ticket));
  return projection.tickets
    .filter((ticket) => inWindowTickets.has(ticket.key))
    .map((ticket) => {
      const first = attempts.get(ticket.attemptIds[0]!)!;
      let title: string | null = null;
      for (let index = ticket.attemptIds.length - 1; index >= 0; index -= 1) {
        title = ticketTitle(attempts.get(ticket.attemptIds[index]!)!);
        if (title !== null) break;
      }
      const parts = maps.has(ticket.key) ? { ...ticket.parts, planning: emptyCost() } : ticket.parts;
      return {
        ticket: ticket.key,
        title,
        score: scoreOf(first),
        path: ticket.attemptIds.map((id) => {
          const attempt = attempts.get(id)!;
          return { attempt: id, rowName: rowName(attempt), grade: attempt.grade };
        }),
        attempts: ticket.attemptIds.length,
        cost: parts === ticket.parts ? ticket.cost : addCost(parts.attempts, parts.reviews),
        parts,
        winning:
          ticket.winning === null
            ? null
            : { attempt: ticket.winning.attempt, rowName: rowName(attempts.get(ticket.winning.attempt)!), cost: ticket.winning.cost },
      };
    });
}

/** The title an Attempt recorded for its Ticket, or null for an older event that carried none. */
function ticketTitle(attempt: ProjectedAttempt): string | null {
  const spec = attempt.started['spec'];
  const title = typeof spec === 'object' && spec !== null ? (spec as Record<string, unknown>)['title'] : null;
  return typeof title === 'string' && title !== '' ? title : null;
}

function scoreOf(attempt: ProjectedAttempt): ScoreSummary {
  const router = attempt.started['router'];
  const recorded = typeof router === 'object' && router !== null ? (router as Record<string, unknown>) : {};
  const size = isSize(recorded['size']) ? recorded['size'] : null;
  const verifiable = typeof recorded['verifiable'] === 'boolean' ? recorded['verifiable'] : null;
  return { size, verifiable, unscored: isUnscored({ size, verifiable }) };
}

function graderLine(projection: Projection, inWindow: readonly ProjectedAttempt[], from: Date, now: Date): GraderLine {
  const compared = inWindow.filter((attempt) => attempt.grade !== null && attempt.verdict !== null);
  const agreed = compared.filter((attempt) => attempt.verdict?.grade === attempt.grade).length;
  const runs = projection.graderRuns.filter((run) => {
    const at = Date.parse(run.ts);
    return at >= from.getTime() && at <= now.getTime();
  });
  const used = runs.map((run) => sevenDayUsedPct(run)).filter((pct): pct is number => pct !== null);
  return {
    compared: compared.length,
    agreed,
    agreementRate: compared.length === 0 ? null : agreed / compared.length,
    runs: runs.length,
    notionalCostUSD: runs.reduce((sum, run) => sum + (typeof run['notionalCostUSD'] === 'number' ? run['notionalCostUSD'] : 0), 0),
    sevenDayPct: used.length === 0 ? null : used.reduce((sum, pct) => sum + pct, 0),
  };
}

/**
 * Every Wayfinder map with a Planning session started in the window. Its cost covers all its
 * sessions, whenever each ran, and never any Ticket cost.
 */
function mapCostRows(
  projection: Projection,
  maps: ReadonlyMap<string, MapRef>,
  from: Date,
  now: Date,
): MapCostRow[] {
  const rows = new Map<string, { row: MapCostRow; inWindow: boolean }>();
  for (const session of projection.sessions) {
    if (session.repo === null || session.issue === null) continue;
    const ref = maps.get(`${session.repo}#${session.issue}`);
    if (ref === undefined) continue;
    let entry = rows.get(ref.map);
    if (entry === undefined) {
      entry = { row: { map: ref.map, title: ref.title, sessions: 0, cost: emptyCost() }, inWindow: false };
      rows.set(ref.map, entry);
    }
    entry.row.sessions += 1;
    addCostInto(entry.row.cost, session.cost);
    const started = Date.parse(session.started.ts);
    if (started >= from.getTime() && started <= now.getTime()) {
      entry.inWindow = true;
    }
  }
  return [...rows.values()].filter((entry) => entry.inWindow).map((entry) => entry.row);
}

/**
 * The map each session's issue is or sits under, by `owner/repo#N`. Read through `gh`; an issue
 * `gh` can't give is simply absent, so its sessions stay in the Planning line alone.
 */
export function readSessionMaps(
  projection: Projection,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Map<string, MapRef> {
  const byRepo = new Map<string, Set<number>>();
  for (const session of projection.sessions) {
    if (session.repo === null || session.issue === null) continue;
    const numbers = byRepo.get(session.repo) ?? new Set<number>();
    numbers.add(session.issue);
    byRepo.set(session.repo, numbers);
  }

  const refs = new Map<string, MapRef>();
  for (const [repo, numbers] of byRepo) {
    const issues = readIssuesByNumber(repo, [...numbers], env, cwd);
    const parentNumbers = new Set<number>();
    for (const issue of issues.values()) {
      if (issue.parent !== null && !issues.has(issue.parent)) {
        parentNumbers.add(issue.parent);
      }
    }
    const parents = readIssuesByNumber(repo, [...parentNumbers], env, cwd);
    for (const [number, issue] of issues) {
      const ref = mapRefOf(repo, issue, issues, parents);
      if (ref !== null) {
        refs.set(`${repo}#${number}`, ref);
      }
    }
  }
  return refs;
}

/** The map an issue is, or the map it sits directly under; null for anything else. */
function mapRefOf(
  repo: string,
  issue: Issue,
  issues: ReadonlyMap<number, Issue>,
  parents: ReadonlyMap<number, Issue>,
): MapRef | null {
  if (isWayfinderMap(issue)) {
    return { map: `${repo}#${issue.number}`, title: issue.title };
  }
  if (issue.parent === null) {
    return null;
  }
  const parent = issues.get(issue.parent) ?? parents.get(issue.parent);
  return parent !== undefined && isWayfinderMap(parent)
    ? { map: `${repo}#${parent.number}`, title: parent.title }
    : null;
}

function planningLine(projection: Projection, from: Date, now: Date): PlanningLine {
  const sessions = projection.sessions.filter((session) => {
    const started = Date.parse(session.started.ts);
    return started >= from.getTime() && started <= now.getTime();
  });
  const byKind = Object.fromEntries(PLANNING_KINDS.map((kind) => [kind, 0])) as Record<PlanningKind, number>;
  let tokens = 0;
  let notionalCostUSD = 0;
  const used: number[] = [];
  for (const session of sessions) {
    if (session.kind !== null) {
      byKind[session.kind] += 1;
    }
    const observed = session.observed;
    for (const bucket of bucketsOf(session.observed)) {
      tokens += bucket.inputMiss + bucket.inputHit + bucket.cacheWrite + bucket.output;
    }
    const cost = observed?.['notionalCostUSD'];
    if (typeof cost === 'number') {
      notionalCostUSD += cost;
    }
    const pct = sevenDayUsedPct(observed);
    if (pct !== null) {
      used.push(pct);
    }
  }
  return {
    sessions: sessions.length,
    byKind,
    tokens,
    notionalCostUSD,
    sevenDayPct: used.length === 0 ? null : used.reduce((sum, pct) => sum + pct, 0),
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
    const row =
      groups.get(name) ??
      { name, reviews: 0, clean: 0, assisted: 0, failed: 0, ungraded: 0, overrides: 0, ...emptyCost() };
    row.reviews += 1;
    row[review.grade ?? 'ungraded'] += 1;
    if (review.override) row.overrides += 1;
    addCostInto(row, review.cost);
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

const COLUMNS: ReadonlyArray<[keyof TierCounts, string]> = [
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
const DEEPSEEK_LABEL = 'DeepSeek $';
const NOTIONAL_LABEL = '~notional $';


export function renderReport(report: ReportModel): string {
  const lines: string[] = [];
  lines.push(
    `cph report: last ${report.window.days} days (${day(report.window.from)} to ${day(report.window.to)}) · Ladder v${report.ladderVersion}`,
    '',
  );

  const unmarked = report.needsYou.filter((item) => item.reason === 'unmarked');
  const unreviewed = report.needsYou.filter((item) => item.reason === 'review');
  const nothing =
    report.needsYou.length === 0 && report.disagreements.length === 0 && report.retroCandidates.length === 0 && report.ungraded === 0;
  if (nothing) {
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
  if (report.disagreements.length > 0) {
    lines.push('Needs you (Grade v1 and the grader disagree):');
    for (const item of report.disagreements) {
      lines.push(
        `  ${item.attempt}  ${item.ticket}  ${item.tier ?? 'Off-Ladder'}  Grade v1 ${item.grade}, grader ${item.graderGrade}: ${item.graderReason}`,
      );
    }
  }
  if (report.retroCandidates.length > 0) {
    lines.push('Needs you (retro candidates: environment Blame):');
    for (const item of report.retroCandidates) {
      const blame = item.inferred ? 'inferred' : 'mine';
      const reason = item.graderReason === null ? '' : `: ${item.graderReason}`;
      lines.push(`  ${item.attempt}  ${item.ticket}  ${item.tier ?? 'Off-Ladder'}  ${blame}${reason}`);
      for (const path of item.transcripts) {
        lines.push(`    ${path}`);
      }
    }
  }
  if (report.ungraded > 0) {
    lines.push(`Needs you: ${plural(report.ungraded, 'Attempt')} ungraded; run \`cph grade\``);
  }
  lines.push('');

  const rows = [...report.tiers, ...report.offLadder];
  const nameWidth = Math.max('Tier'.length, ...rows.map((row) => row.name.length));
  const modelWidth = Math.max('Model'.length, ...rows.map((row) => (row.model ?? '-').length));
  const labels = [...COLUMNS.map(([, label]) => label), QUOTA_LABEL, DEEPSEEK_LABEL, NOTIONAL_LABEL];
  const format = (name: string, model: string, cells: string[]): string =>
    [name.padEnd(nameWidth), model.padEnd(modelWidth), ...cells.map((cell, index) => cell.padStart(labels[index]!.length))]
      .join('  ')
      .trimEnd();
  const header = format('Tier', 'Model', labels);
  const body = (row: TierRow): string =>
    format(row.name, row.model ?? '-', [
      ...COLUMNS.map(([key]) => String(row[key])),
      quotaCell(row.sevenDayPct),
      usd(row.deepseekUSD),
      notional(row.notionalCostUSD),
    ]);

  lines.push(header, ...report.tiers.map(body));
  if (report.offLadder.length > 0) {
    lines.push('-'.repeat(header.length), ...report.offLadder.map(body));
  }
  lines.push(
    '',
    DOLLARS_NOTE,
  );
  const unpriced = rows.reduce((sum, row) => sum + row.unpricedTokens, 0);
  if (unpriced > 0) {
    lines.push(`${unpriced.toLocaleString('en-US')} DeepSeek tokens ran on a model the price table lacks, so DeepSeek $ is short by their cost.`);
  }
  if (report.tickets.length > 0) {
    lines.push(
      '',
      'Ticket cost (each Ticket with an Attempt in the window, over all its parts, whenever each ran; Winner is the newest done Attempt, Attempts only)',
      ...table(
        [
          'Ticket',
          'Attempts',
          QUOTA_LABEL,
          DEEPSEEK_LABEL,
          NOTIONAL_LABEL,
          'plan 7d',
          'plan $',
          'plan ~$',
          'att 7d',
          'att $',
          'att ~$',
          'rev 7d',
          'rev $',
          'rev ~$',
          'Winner',
          `win ${QUOTA_LABEL}`,
          `win ${DEEPSEEK_LABEL}`,
          `win ${NOTIONAL_LABEL}`,
        ],
        report.tickets.map((row) => [
          row.ticket,
          String(row.attempts),
          quotaCell(row.cost.sevenDayPct),
          usd(row.cost.deepseekUSD),
          notional(row.cost.notionalCostUSD),
          quotaCell(row.parts.planning.sevenDayPct),
          usd(row.parts.planning.deepseekUSD),
          notional(row.parts.planning.notionalCostUSD),
          quotaCell(row.parts.attempts.sevenDayPct),
          usd(row.parts.attempts.deepseekUSD),
          notional(row.parts.attempts.notionalCostUSD),
          quotaCell(row.parts.reviews.sevenDayPct),
          usd(row.parts.reviews.deepseekUSD),
          notional(row.parts.reviews.notionalCostUSD),
          row.winning?.rowName ?? '-',
          quotaCell(row.winning?.cost.sevenDayPct ?? null),
          row.winning === null ? '-' : usd(row.winning.cost.deepseekUSD),
          row.winning === null ? '-' : notional(row.winning.cost.notionalCostUSD),
        ]),
      ),
    );
  }
  if (report.maps.length > 0) {
    lines.push(
      '',
      'Map cost (each Wayfinder map with a Planning session in the window, over all its Planning sessions)',
      ...table(
        ['Map', 'Title', 'Sessions', QUOTA_LABEL, DEEPSEEK_LABEL, NOTIONAL_LABEL],
        report.maps.map((row) => [
          row.map,
          row.title ?? '-',
          String(row.sessions),
          quotaCell(row.cost.sevenDayPct),
          usd(row.cost.deepseekUSD),
          notional(row.cost.notionalCostUSD),
        ]),
      ),
    );
  }
  lines.push('', graderText(report.grader, report.priceTable), planningText(report.planning));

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
        ['Tier', 'Reviews', 'clean', 'assisted', 'failed', 'ungraded', 'Override', QUOTA_LABEL, DEEPSEEK_LABEL, NOTIONAL_LABEL],
        report.reviewGrades.map((row) => [
          row.name,
          ...[row.reviews, row.clean, row.assisted, row.failed, row.ungraded, row.overrides].map(String),
          quotaCell(row.sevenDayPct),
          usd(row.deepseekUSD),
          notional(row.notionalCostUSD),
        ]),
      ),
    );
  }
  lines.push('', 'See this on the page, with each Needs you item linked to its fix: run `cph ui`, then open Report.');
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
  const days = parseWindowDays(values.days);
  if (days === null) {
    throw new CphError(`--days must be a positive number, not "${String(values.days)}"`);
  }

  const report = readReport(context.env, days, new Date(), context.cwd);
  context.stdout.write(values.json ? `${JSON.stringify(report)}\n` : renderReport(report));
  return 0;
}

/** Collects first, so the report is never staler than the transcripts on disk, then builds it. */
export function readReport(env: NodeJS.ProcessEnv, days: number, now = new Date(), cwd = process.cwd()): ReportModel {
  const store = new EventStore({ env });
  sweep(store, env);
  const projection = project(store.readEvents());
  return buildReport(projection, configFromEnv(env), now, days, readSessionMaps(projection, env, cwd));
}

function emptyRow(name: string, model: string | null): TierRow {
  return {
    name,
    model,
    ...emptyCost(),
    attempts: 0,
    viaEscalation: 0,
    clean: 0,
    assisted: 0,
    failed: 0,
    done: 0,
    escalated: 0,
    abandoned: 0,
    open: 0,
    unmarked: 0,
    overrides: 0,
  };
}

function count(row: TierRow, attempt: ProjectedAttempt): void {
  row.attempts += 1;
  if (attempt.viaEscalation) row.viaEscalation += 1;
  if (attempt.grade !== null) row[attempt.grade] += 1;
  if (attempt.endReason !== null) row[attempt.endReason] += 1;
  if (attempt.open) row.open += 1;
  if (attempt.unmarked) row.unmarked += 1;
  if (attempt.override) row.overrides += 1;
  addCostInto(row, attempt.cost);
}


function day(iso: string): string {
  return iso.slice(0, 10);
}
