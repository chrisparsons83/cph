import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { claudeConfigDir } from './claude-transcripts.js';
import type { CommandContext } from './end-commands.js';
import { CphError } from './errors.js';

/**
 * How long Claude Code keeps transcripts. The store's copies are the record; this is the second
 * safeguard, so a missed collect can't lose a transcript.
 */
export const TRANSCRIPT_RETENTION_DAYS = 365;

/** `cph setup`: raises Claude Code's `cleanupPeriodDays` to a year, never lowering it. */
export function runSetup(args: string[], context: CommandContext): number {
  parseArgs({ args, options: {}, strict: true });
  const directory = claudeConfigDir(context.env);
  const path = join(directory, 'settings.json');

  let settings: Record<string, unknown> = {};
  if (existsSync(path)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      throw new CphError(`${path}: settings.json is not valid JSON; fix it, then run cph setup again`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new CphError(`${path}: settings.json is not a JSON object`);
    }
    settings = parsed as Record<string, unknown>;
  }

  const current = settings['cleanupPeriodDays'];
  if (typeof current === 'number' && current >= TRANSCRIPT_RETENTION_DAYS) {
    context.stdout.write(`${path}: cleanupPeriodDays is already ${current}\n`);
    return 0;
  }
  settings['cleanupPeriodDays'] = TRANSCRIPT_RETENTION_DAYS;
  mkdirSync(directory, { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(temporary, path);
  context.stdout.write(`${path}: cleanupPeriodDays ${current === undefined ? 'unset' : String(current)} → ${TRANSCRIPT_RETENTION_DAYS}\n`);
  return 0;
}
