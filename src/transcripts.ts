import type { Route } from './config.js';
import type { QuotaWindow } from './quota.js';

/** The parts of a Harness's leftover transcripts that every collector reads the same way. */

/**
 * What cph sends when it Resumes a conversation. The transcripts log it as the human's own message,
 * so every reader has to know it by its text. Never reword it: old transcripts hold these words.
 */
export const RESUME_MESSAGE = 'cph: your Harness stopped and this conversation was reopened. Continue where you left off.';

/** Whether this user message is cph's own, sent on a Resume, and so no turn of the human's. */
export function isResumeMessage(text: string): boolean {
  return text.trim() === RESUME_MESSAGE;
}

export interface TranscriptFile {
  path: string;
  content: string;
  /** A subagent session, rather than one started from the worktree. */
  subagent: boolean;
}

export interface TokenBucket {
  /** The start of the hour, as `YYYY-MM-DDTHH:00:00Z`. */
  hour: string;
  model: string;
  inputMiss: number;
  inputHit: number;
  cacheWrite: number;
  output: number;
}

export type TokenCounts = Omit<TokenBucket, 'hour' | 'model'>;

/** The token buckets a snapshot holds, with a missing count read as 0. */
export function bucketsOf(observed: Record<string, unknown> | null): TokenBucket[] {
  const tokens = observed?.['tokens'];
  if (!Array.isArray(tokens)) return [];
  return tokens.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { hour, model, inputMiss, inputHit, cacheWrite, output } = entry as Record<string, unknown>;
    if (typeof hour !== 'string' || typeof model !== 'string') return [];
    const count = (value: unknown): number => (typeof value === 'number' ? value : 0);
    return [{ hour, model, inputMiss: count(inputMiss), inputHit: count(inputHit), cacheWrite: count(cacheWrite), output: count(output) }];
  });
}

export interface RouteDrift {
  at: string;
  field: 'model' | 'effort';
  from: string;
  to: string;
}

/** Where a hit was read from: the transcript's own message, or a quota sample near 100%. */
export interface RateLimitHit {
  at: string;
  /** The window the limit belongs to, or null when the message doesn't say. */
  window: QuotaWindow | null;
  source: 'transcript' | 'samples';
}

export interface ActivityWindow {
  /** The Harness's home directory holding its session logs. */
  home: string;
  worktree: string;
  /** Records at or after this instant count. */
  from: Date;
  /** Records before this instant count; null means no later Attempt used the path. */
  until: Date | null;
  /** The pinned Route the Attempt was logged with; drift is measured from it. */
  route: Pick<Route, 'model' | 'effort'>;
  /**
   * Only these Harness sessions count, when given: a Planning session in a shared worktree (the
   * main one, for Triage) must not take in sessions started there by hand.
   */
  sessionIds?: readonly string[] | null;
}

/** One top-level conversation a Harness saved in a worktree, as far as a Resume needs to know it. */
export interface SavedConversation {
  /** The session ID the Harness resumes it by. */
  id: string;
  /** When it was opened, which may be before the window it was looked for in. */
  startedAt: string;
  /** Its newest message inside the window it was looked for in. */
  lastActivityAt: string;
  /** The first message the human sent in it, or null when there is none. */
  opening: string | null;
  /** The conversations it was carried on from, such as the one a `/clear` left; empty when not known. */
  after: string[];
}

/** These conversations, and every one carried on from them, however many times they were cleared. */
export function withSuccessors(ids: readonly string[], saved: readonly SavedConversation[]): Set<string> {
  const found = new Set(ids);
  for (let known = -1; known !== found.size; ) {
    known = found.size;
    for (const { id, after } of saved) {
      if (after.some((earlier) => found.has(earlier))) found.add(id);
    }
  }
  return found;
}

export interface HarnessActivity {
  /** Every file with activity inside the window, top-level sessions first. */
  files: TranscriptFile[];
  startedAt: string | null;
  lastActivityAt: string | null;
  humanTurns: number;
  commandTurns: number;
  followUpTurns: number;
  /** Per hour and model, oldest hour first, each response counted once. */
  tokens: TokenBucket[];
  /**
   * A size measure, never dollars: Claude Code's own running `totalCostUSD`, summed over its
   * session files. A Harness that only reports tokens leaves it at 0.
   */
  notionalCostUSD: number;
  routeDrift: RouteDrift[];
  /** Times the subscription's usage limit stopped a request, from the Harness's own messages. */
  rateLimitHits: RateLimitHit[];
  /** The Review result the Harness's last summary line gave, or null when it gave none. */
  reviewResult: ReviewResult | null;
  /** When the human last typed into a top-level session, a message or a command; null when never. */
  lastHumanAt: string | null;
  /** When the last assistant message was written, if it ends with the line `Implement result: committed`; else null. */
  implementResultAt: string | null;
  /** When the last assistant message was written, if it holds the Review result lines; else null. */
  reviewResultAt: string | null;
}

/**
 * What a Review found: the findings it fixed, how many of those were Defects, the judgement calls
 * it raised (applied and left together), and how many of those it applied. `applied` is null when
 * the Review did not say; `defects` is null when it did not say, or said more than it fixed.
 */
export interface ReviewResult {
  fixed: number;
  judgementCalls: number;
  applied: number | null;
  defects: number | null;
}

export function emptyActivity(): HarnessActivity {
  return {
    files: [],
    startedAt: null,
    lastActivityAt: null,
    humanTurns: 0,
    commandTurns: 0,
    followUpTurns: 0,
    tokens: [],
    notionalCostUSD: 0,
    routeDrift: [],
    rateLimitHits: [],
    reviewResult: null,
    lastHumanAt: null,
    implementResultAt: null,
    reviewResultAt: null,
  };
}

/** The hour a moment falls in, as the bucket key `YYYY-MM-DDTHH:00:00Z`. */
export function hourOf(at: number): string {
  return `${new Date(at).toISOString().slice(0, 13)}:00:00Z`;
}

/** Widen the window to include one record's timestamp. */
export function touchActivity(activity: HarnessActivity, at: string): void {
  if (activity.startedAt === null || at < activity.startedAt) activity.startedAt = at;
  if (activity.lastActivityAt === null || at > activity.lastActivityAt) activity.lastActivityAt = at;
}

/** Add one response's usage to its hour-and-model bucket, creating the bucket if needed. */
export function addTokens(
  buckets: Map<string, TokenBucket>,
  hour: string,
  model: string,
  counts: TokenCounts,
): void {
  const key = `${hour} ${model}`;
  let bucket = buckets.get(key);
  if (bucket === undefined) {
    bucket = { hour, model, inputMiss: 0, inputHit: 0, cacheWrite: 0, output: 0 };
    buckets.set(key, bucket);
  }
  bucket.inputMiss += counts.inputMiss;
  bucket.inputHit += counts.inputHit;
  bucket.cacheWrite += counts.cacheWrite;
  bucket.output += counts.output;
}

export function sortedTokens(buckets: Map<string, TokenBucket>): TokenBucket[] {
  return [...buckets.values()].sort((a, b) => a.hour.localeCompare(b.hour) || a.model.localeCompare(b.model));
}

/** Parse JSONL, skipping lines a live session was still writing or that are otherwise unreadable. */
export function parseJsonLines(content: string): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const line of content.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null) rows.push(parsed as Record<string, unknown>);
    } catch {
      // A partial last line; the rest of the file is still worth reading.
    }
  }
  return rows;
}

/**
 * Changes in `(model, effort)` from the pinned Route. Callers feed it records in log order;
 * one tracker spans every top-level session so a `/clear` or overlapping session cannot reset
 * the Route and report the same change twice.
 */
export class RouteDriftTracker {
  readonly drift: RouteDrift[] = [];
  private current: { model: string; effort: string };

  constructor(route: Pick<Route, 'model' | 'effort'>) {
    this.current = { model: route.model, effort: route.effort };
  }

  apply(at: string, model: unknown, effort: unknown): void {
    if (typeof model === 'string' && model !== this.current.model) {
      this.drift.push({ at, field: 'model', from: this.current.model, to: model });
      this.current.model = model;
    }
    if (typeof effort === 'string' && effort !== this.current.effort) {
      this.drift.push({ at, field: 'effort', from: this.current.effort, to: effort });
      this.current.effort = effort;
    }
  }
}

const IMPLEMENT_RESULT_LINE = 'Implement result: committed';

/** Whether this assistant text's last line is `/implement`'s `Implement result: committed`. */
export function endsWithImplementResult(text: string): boolean {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  return lines.at(-1)?.trim() === IMPLEMENT_RESULT_LINE;
}

/**
 * Notes, in a Harness's own top-level records, the moments Finished is read from: the human's
 * newest turn, and the last assistant message when it holds a result line. A result line that
 * more assistant text follows no longer counts. Callers feed it in any order.
 */
export class FinishedTracker {
  private lastAssistantAt: string | null = null;

  constructor(private readonly activity: HarnessActivity) {}

  human(at: string): void {
    this.activity.lastHumanAt = later(this.activity.lastHumanAt, at);
  }

  assistant(at: string, text: string): void {
    // Records with no text (tool calls, thinking) are not messages the human reads.
    if (text.trim() === '' || (this.lastAssistantAt !== null && at < this.lastAssistantAt)) return;
    this.lastAssistantAt = at;
    this.activity.implementResultAt = endsWithImplementResult(text) ? at : null;
    this.activity.reviewResultAt = parseReviewResult(text) !== null ? at : null;
  }
}

function later(current: string | null, at: string): string {
  return current === null || at > current ? at : current;
}

/**
 * Whether a result line written at `resultAt` still stands: it came after the human's last
 * message, so no Follow-up turn has cleared it.
 */
export function standsAfterHuman(resultAt: string | null, lastHumanAt: string | null): boolean {
  return resultAt !== null && (lastHumanAt === null || resultAt > lastHumanAt);
}

const REVIEW_RESULT_LINE = /^\s*Review result: fixed (\d+), judgement calls (\d+)\s*$/;
const JUDGEMENT_CALLS_APPLIED_LINE = /^\s*Judgement calls applied: (\d+)\s*$/;
const DEFECTS_FIXED_LINE = /^\s*Defects fixed: (\d+)\s*$/;

/**
 * The Review result from the last line of this one text that reads `Review result: fixed N, judgement calls M`
 * (across texts, `ReviewResultTracker` keeps the earliest). Its `applied` comes from a
 * `Judgement calls applied: K` line directly before it, and its `defects` from a
 * `Defects fixed: D` line directly before that one; each is null without its line.
 */
export function parseReviewResult(text: string): ReviewResult | null {
  let result: ReviewResult | null = null;
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const match = REVIEW_RESULT_LINE.exec(lines[index] ?? '');
    if (match !== null) {
      const fixed = Number(match[1]);
      const applied = countOn(lines[index - 1], JUDGEMENT_CALLS_APPLIED_LINE);
      const defects = applied === null ? null : countOn(lines[index - 2], DEFECTS_FIXED_LINE);
      result = {
        fixed,
        judgementCalls: Number(match[2]),
        applied,
        defects: defects !== null && defects <= fixed ? defects : null,
      };
    }
  }
  return result;
}

function countOn(line: string | undefined, pattern: RegExp): number | null {
  const match = pattern.exec(line ?? '');
  return match === null ? null : Number(match[1]);
}

/**
 * Keeps the Review result from the earliest assistant text that has one: a Review that writes
 * the line again after the human asks for more work must not overwrite the real result. Callers
 * feed it the Harness's own top-level text; the earlier timestamp wins, and the first record wins a tie.
 */
export class ReviewResultTracker {
  result: ReviewResult | null = null;
  private at: string | null = null;

  apply(at: string, text: string): void {
    const found = parseReviewResult(text);
    if (found !== null && (this.at === null || at < this.at)) {
      this.result = found;
      this.at = at;
    }
  }
}
