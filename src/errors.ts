/** An error the CLI can report without a stack trace. */
export class CphError extends Error {
  override name = 'CphError';

  constructor(message?: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** A record the caller named that does not exist, which the page answers with a 404. */
export class NotFound extends CphError {
  override name = 'NotFound';
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
