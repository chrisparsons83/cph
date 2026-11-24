import { readFileSync } from 'node:fs';

import type { CommandContext } from './end-commands.js';
import { recordSample, sampleFromStatusInput, statusLine } from './quota.js';
import { EventStore } from './store.js';

/**
 * `cph statusline`: Claude Code's status-line command. It reads the session's JSON from stdin,
 * records the quota as a sample, and prints a short line. A status line must never fail, so
 * input it can't use prints what it can and exits 0.
 */
export function runStatusline(_args: string[], context: CommandContext): number {
  const sample = sampleFromStatusInput(parseInput(readStdin()), new Date());
  if (sample === null) {
    return 0;
  }
  const store = new EventStore({ env: context.env });
  try {
    recordSample(store, sample);
  } catch {
    // An unwritable store costs a sample, not the status bar.
  }
  context.stdout.write(`${statusLine(sample)}\n`);
  return 0;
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

