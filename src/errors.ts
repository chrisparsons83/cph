/** An error the CLI can report without a stack trace. */
export class CphError extends Error {
  override name = 'CphError';
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
