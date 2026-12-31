import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { RouteChoice } from './config.js';
import { homeDirectory } from './home.js';

/** The dsh adapter's provider; dsh-tui names it beside the model ID in its saved route. */
export const DSH_PROVIDER = 'deepseek-official';

/**
 * `~/.dsh-tui`, where dsh-tui keeps its saved `/model` and `/effort` choices. It reads them
 * once at boot, after every config layer, so writing the planned Route here is what makes
 * it stick. dsh-tui builds the path from the home directory it inherits.
 */
export function dshPrefsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(homeDirectory(env), '.dsh-tui');
}

/**
 * Writes both preference files before dsh-tui starts. Its saved model is a complete
 * `{provider, model}` pair, so both keys are always written together.
 */
export function writeDshPrefs(route: RouteChoice, env: NodeJS.ProcessEnv = process.env): void {
  const dir = dshPrefsDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJson(join(dir, 'model.json'), { provider: DSH_PROVIDER, model: route.model });
  writeJson(join(dir, 'effort.json'), { effort: route.effort });
}

/**
 * dsh-tui gets the worktree target and one prompt. Orca's args are Claude-specific and
 * dropped; the prompt follows `--`, which dsh-tui hands to the agent as literal text.
 */
export function dshLaunchArgs(prompt: string): string[] {
  return ['.', '--', prompt];
}

/** Reopens one conversation by its session ID, sending `message` in it unless it is null. */
export function dshResumeArgs(conversation: string, message: string | null): string[] {
  return ['.', `--resume=${conversation}`, ...(message === null ? [] : ['--', message])];
}

/** Written whole, so dsh-tui never boots on half of a Route. */
function writeJson(path: string, value: unknown): void {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}
