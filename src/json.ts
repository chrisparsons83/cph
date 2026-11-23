import { CphError } from './errors.js';

/** Parses a helper command's JSON output, naming the command when it isn't JSON. */
export function parseJsonOutput(text: string, command: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new CphError(`${command} did not return JSON`);
  }
}

/** The value as a plain object, or an empty one, so optional fields read as undefined. */
export function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}
