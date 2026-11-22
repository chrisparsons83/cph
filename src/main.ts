import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { CphError } from './errors.js';

export function runMain(action: () => number | Promise<number>): Promise<void> {
  return Promise.resolve()
    .then(action)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      if (error instanceof CphError) {
        console.error(`cph: ${error.message}`);
      } else if (process.env['CPH_DEBUG']) {
        console.error(error);
      } else {
        console.error(`cph: ${error instanceof Error ? error.message : String(error)}`);
      }
      process.exitCode = 1;
    });
}

export const VERSION = readPackageVersion();

function readPackageVersion(): string {
  try {
    const path = fileURLToPath(new URL('../package.json', import.meta.url));
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && typeof (parsed as { version?: unknown }).version === 'string') {
      return (parsed as { version: string }).version;
    }
  } catch {
    // A global install always has package.json; fall back rather than fail --version.
  }
  return '0.0.0';
}
