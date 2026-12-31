import { conversationsOf, pinnedSessionId, resumedConversations } from './collector.js';
import { record as fieldsOf } from './json.js';
import type { ProjectedRecord, Projection } from './projection.js';
import type { EventStore, StoredEvent } from './store.js';
import { withSuccessors, type SavedConversation } from './transcripts.js';

/** The conversation the record was last in: after a `/clear` it is not the one pinned at launch. */
export function newestConversation(
  store: EventStore,
  projection: Projection,
  record: ProjectedRecord,
  env: NodeJS.ProcessEnv,
): string | null {
  const newest = ownConversations(store, record, conversationsOf(projection, record, env)).reduce<SavedConversation | null>(
    (found, candidate) => (found === null || candidate.lastActivityAt > found.lastActivityAt ? candidate : found),
    null,
  );
  return newest?.id ?? null;
}

/** Triage runs in the main worktree, among conversations started there by hand. Everything else has its own. */
function sharesItsWorktree(record: ProjectedRecord): boolean {
  return record.family === 'session' && record.kind === 'triage';
}

/**
 * The conversations that are the record's own. A neighbour's can be active in its window: an
 * Attempt's tab may stay open while its Review runs. Claude's are the one pinned at launch, any the
 * record was resumed on, and any a `/clear` in one of those led to. dsh pins none and names no
 * successor, so there they are the ones opened since the record started, or, in the shared main
 * worktree, the one that opens with the record's prompt.
 */
function ownConversations(store: EventStore, record: ProjectedRecord, saved: readonly SavedConversation[]): SavedConversation[] {
  const pinned = pinnedSessionId(record.started);
  const own = withSuccessors([...(pinned === null ? [] : [pinned]), ...resumedConversations(record.resumes)], saved);
  if (pinned !== null) return saved.filter(({ id }) => own.has(id));
  if (!sharesItsWorktree(record)) {
    return saved.filter(({ id, startedAt }) => own.has(id) || startedAt >= record.started.ts);
  }
  const prompt = promptOf(store, record.started);
  return saved.filter(({ id, opening }) => own.has(id) || (prompt !== null && opening?.trim() === prompt.trim()));
}

/** The prompt a record was started on, or null when it was not recorded or can't be read. */
export function promptOf(store: EventStore, started: StoredEvent): string | null {
  const sha256 = fieldsOf(started['prompt'])['sha256'];
  try {
    return typeof sha256 === 'string' ? store.readBlob(sha256) : null;
  } catch {
    return null;
  }
}
