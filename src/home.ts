import { homedir } from 'node:os';
import { resolve } from 'node:path';

/** The home directory a shell would expand `~` to, taken from the given environment. */
export function homeDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const home = env['HOME'];
  return resolve(home !== undefined && home.trim() !== '' ? home : homedir());
}
