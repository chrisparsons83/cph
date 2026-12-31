import { finishedWork } from './collector.js';
import { project } from './projection.js';
import { ResumeStates } from './resume.js';
import { sha256, type EventStore } from './store.js';

/**
 * A value that moves whenever anything the board or a Ticket detail shows from the store has
 * changed: a new event (snapshots included), or work that started or stopped being Finished or Interrupted.
 * The page polls it and rereads only when it moves. It asks `gh` nothing.
 */
export function readRevision(store: EventStore, env: NodeJS.ProcessEnv): string {
  const events = store.readEvents();
  const projection = project(events);
  const finished = [...finishedWork(projection, env)].sort();
  const interrupted = [...new ResumeStates(projection).interrupted()].sort();
  return sha256(JSON.stringify({ events: events.length, last: events.at(-1)?.id ?? null, finished, interrupted })).slice(0, 16);
}
