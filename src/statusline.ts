import { readFileSync } from 'node:fs';

import type { CommandContext } from './end-commands.js';
import { readSamples, recordSample, sampleFromStatusInput, statusLine, type QuotaSample } from './quota.js';
import { EventStore } from './store.js';

/**
 * `cph statusline`: Claude Code's status-line command. It reads the session's JSON from stdin,
 * records the quota and the session's cost as a sample, and prints a short line. A status line must never fail, so
 * input it can't use prints what it can and exits 0.
 */
export function runStatusline(_args: string[], context: CommandContext): number {
  const input = parseInput(readStdin());
  const sample = sampleFromStatusInput(input, new Date());
  if (sample === null) {
    // No quota to show (an API-key session, or before the first response): the model keeps the bar from going blank.
    const model = modelName(input);
    if (model !== null) context.stdout.write(`${model}\n`);
    return 0;
  }
  const store = new EventStore({ env: context.env });
  let history: QuotaSample[] = [];
  try {
    history = readSamples(store);
    recordSample(store, sample, history.at(-1));
  } catch {
    // An unwritable store costs a sample, and an unreadable one the estimate, not the status bar.
  }
  context.stdout.write(`${statusLine(sample, history)}\n`);
  return 0;
}

/** The model's display name from Claude Code's input, or null when it has none. */
function modelName(input: unknown): string | null {
  if (typeof input !== 'object' || input === null) return null;
  const model = (input as { model?: unknown }).model;
  if (typeof model !== 'object' || model === null) return null;
  const name = (model as { display_name?: unknown }).display_name;
  return typeof name === 'string' && name !== '' ? name : null;
}

function readStdin(): string {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function parseInput(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

