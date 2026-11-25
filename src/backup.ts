import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { canonical } from './attempt.js';
import type { CommandContext } from './end-commands.js';
import { CphError } from './errors.js';
import { runCommand, tryRunCommand } from './exec.js';
import { EventStore } from './store.js';

/**
 * `cph backup`: the store is a git repo pushed to a private remote. This is the only place cph
 * commits: it deletes the blobs no event references, commits everything, and pushes.
 */
export function runBackup(args: string[], context: CommandContext): number {
  parseArgs({ args, options: {}, strict: true });
  const store = new EventStore({ env: context.env });
  const home = store.paths.home;
  const git = (gitArgs: string[]) => tryRunCommand('git', gitArgs, { cwd: home, env: context.env });

  const topLevel = git(['rev-parse', '--show-toplevel'])?.stdout.trim();
  if (topLevel === undefined || canonical(topLevel) !== canonical(home)) {
    throw new CphError(`the store at ${home} is not a git repo; run \`git init\` there and add a private remote`);
  }
  const remotes = (git(['remote'])?.stdout ?? '').split('\n').filter((line) => line.trim() !== '');
  if (remotes.length === 0) {
    throw new CphError(`the store at ${home} has no git remote; add a private one with \`git remote add origin <url>\``);
  }

  const deleted = deleteUnreferencedBlobs(store);
  context.stdout.write(`deleted ${deleted} unreferenced blob${deleted === 1 ? '' : 's'}\n`);

  const run = (gitArgs: string[], timeoutMs?: number) =>
    runCommand('git', gitArgs, { cwd: home, env: context.env, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  run(['add', '--all']);
  if (run(['status', '--porcelain']).stdout.trim() === '') {
    context.stdout.write('nothing new to commit\n');
  } else {
    run(['commit', '--quiet', '--message', `cph backup ${new Date().toISOString()}`]);
    context.stdout.write(`committed ${run(['rev-parse', '--short', 'HEAD']).stdout.trim()}\n`);
  }

  // A first push sets the upstream; after that the configured one is used.
  const hasUpstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']) !== null;
  const remote = remotes.includes('origin') ? 'origin' : remotes[0]!;
  run(hasUpstream ? ['push', '--quiet'] : ['push', '--quiet', '--set-upstream', remote, 'HEAD'], PUSH_TIMEOUT_MS);
  context.stdout.write('pushed\n');
  return 0;
}

const PUSH_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * A blob is written just before the event that references it is appended, so a blob this new is
 * kept even when nothing references it yet.
 */
const NEW_BLOB_GRACE_MS = 60 * 60 * 1000;

const BLOB_NAME = /^([0-9a-f]{64})\.zst$/;
const HASH = /[0-9a-f]{64}/g;

/**
 * Deletes every blob whose hash appears in no event and no waiting launch record (a pending
 * launch holds its spec's hash before any event does). Any 64-hex string counts as a reference,
 * so a blob is never deleted on a guess about which fields hold hashes.
 */
function deleteUnreferencedBlobs(store: EventStore, now = Date.now()): number {
  const { blobs, events, pending } = store.paths;
  if (!existsSync(blobs)) {
    return 0;
  }
  store.readEvents(); // Refuse to prune against a log that doesn't parse.
  const sources = [events, ...(existsSync(pending) ? readdirSync(pending).map((name) => join(pending, name)) : [])];
  const referenced = new Set<string>();
  for (const source of sources) {
    if (existsSync(source)) {
      for (const match of readFileSync(source, 'utf8').matchAll(HASH)) {
        referenced.add(match[0]);
      }
    }
  }

  let deleted = 0;
  for (const name of readdirSync(blobs)) {
    const hash = BLOB_NAME.exec(name)?.[1];
    const path = join(blobs, name);
    if (hash !== undefined && !referenced.has(hash) && now - statSync(path).mtimeMs > NEW_BLOB_GRACE_MS) {
      unlinkSync(path);
      deleted += 1;
    }
  }
  return deleted;
}
