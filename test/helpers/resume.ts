import type { TestEnv } from './harness.js';

/** The one message cph sends on a Resume, spelled out: old transcripts hold these exact words. */
export const MESSAGE = 'cph: your Harness stopped and this conversation was reopened. Continue where you left off.';

const T0 = Date.now() - 60 * 60 * 1000;
/** Minutes after a start an hour ago. */
export function at(minutes: number): string {
  return new Date(T0 + minutes * 60 * 1000).toISOString();
}

let seq = 0;
/** Appends one event to the log at the time given. */
export function append(env: TestEnv, type: string, ts: string, body: Record<string, unknown>): void {
  seq += 1;
  env.appendEvent({ v: 1, id: `evt_res_${seq}`, ts, type, ...body });
}
