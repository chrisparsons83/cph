import { BLAMES } from './attempt.js';
import { record } from './json.js';
import type { Grade } from './projection.js';
import type { StoredEvent } from './store.js';

/** Bumped whenever the grader's prompt or schema changes, so every Attempt is graded again. */
export const GRADER_PROMPT_VERSION = 1;

export const GRADES: readonly Grade[] = ['clean', 'assisted', 'failed'];
/** The grader may also say nobody is to blame, which my own Blame can't. */
export const GRADER_BLAMES = [...BLAMES, 'none'] as const;
export const CONFIDENCES = ['low', 'high'] as const;

export type GraderBlame = (typeof GRADER_BLAMES)[number];
export type Confidence = (typeof CONFIDENCES)[number];

/** What the grader judged: the part of a verdict its answer must hold. */
export interface GraderJudgement {
  grade: Grade;
  blame: GraderBlame;
  /** One line. */
  reason: string;
  confidence: Confidence;
}

export interface GraderVerdictEvent extends GraderJudgement {
  type: 'grader.verdict';
  attempt: string;
  run: string;
  promptVersion: number;
  /** SHA-256 of the graded transcripts' own hashes, one per line in snapshot order. */
  transcriptSha256: string;
}

/** A logged verdict as the projection holds it. */
export interface GraderVerdict extends GraderJudgement {
  ts: string;
  run: string;
  promptVersion: number;
}

/** The judgement in a grader's answer, or null when it doesn't match the verdict schema. */
export function parseJudgement(value: unknown): GraderJudgement | null {
  const { grade, blame, reason, confidence } = record(value);
  const oneOf = <T extends string>(choices: readonly T[], candidate: unknown): candidate is T =>
    choices.includes(candidate as T);
  if (
    !oneOf(GRADES, grade) ||
    !oneOf(GRADER_BLAMES, blame) ||
    !oneOf(CONFIDENCES, confidence) ||
    typeof reason !== 'string' ||
    reason.trim() === ''
  ) {
    return null;
  }
  return { grade, blame, reason: reason.trim().split('\n', 1)[0]!, confidence };
}

/** A logged `grader.verdict` event, or null when it is malformed. */
export function verdictOf(event: StoredEvent): GraderVerdict | null {
  const judgement = parseJudgement(event);
  const { run, promptVersion } = event;
  if (judgement === null || typeof run !== 'string' || typeof promptVersion !== 'number') return null;
  return { ...judgement, ts: event.ts, run, promptVersion };
}
