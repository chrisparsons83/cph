import { parseArgs } from 'node:util';

import { parseRouteSpec } from './config.js';
import type { CommandContext } from './end-commands.js';
import { CphError } from './errors.js';
import { planAndLaunch } from './launch.js';
import { resolveRepo } from './orca.js';
import { BUILD_KINDS, DIAGNOSE_NOT_A_BUILD_KIND, type BuildKind } from './pending.js';
import type { Size } from './router.js';

const USAGE =
  'usage: cph start <issue> [--kind implement] [--size s|m|l] ' +
  '[--verifiable yes|no] [--tier <name>] [--route <harness:model:effort>] [--note <text>]';

const SIZES: Record<string, Size> = { s: 'S', m: 'M', l: 'L' };
const VERIFIABLE: Record<string, boolean> = { yes: true, no: false };

/**
 * `cph start N [--kind implement]`: the shell front for the launch planner. It picks or
 * takes the Route, writes the pending-launch record and asks Orca for the Attempt's worktree
 * or tab.
 */
export function runStart(args: string[], context: CommandContext): number {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      kind: { type: 'string' },
      size: { type: 'string' },
      verifiable: { type: 'string' },
      tier: { type: 'string' },
      route: { type: 'string' },
      note: { type: 'string' },
    },
  });

  const [issueArg, ...extra] = positionals;
  if (issueArg === undefined || extra.length > 0) {
    throw new CphError(USAGE);
  }
  const issue = parseIssue(issueArg);

  if (values.kind?.toLowerCase() === 'diagnose') {
    throw new CphError(DIAGNOSE_NOT_A_BUILD_KIND);
  }
  const kind: BuildKind =
    values.kind === undefined
      ? 'implement'
      : parseChoice(values.kind.toLowerCase(), BUILD_KINDS, '--kind');
  const size = values.size === undefined ? undefined : parseSize(values.size);
  const verifiable =
    values.verifiable === undefined
      ? undefined
      : parseChoice(values.verifiable.toLowerCase(), Object.keys(VERIFIABLE), '--verifiable');
  const route = values.route === undefined ? undefined : parseRouteSpec(values.route);

  const repo = resolveRepo(null, context.env, context.cwd);
  const result = planAndLaunch(
    {
      kind,
      repo,
      issue,
      size,
      verifiable: verifiable === undefined ? undefined : VERIFIABLE[verifiable],
      tier: values.tier,
      route,
      note: values.note,
    },
    {
      env: context.env,
      cwd: context.cwd,
      // Shown before anything launches, so it reads as advice on this launch.
      onPreview: ({ headroom }) => {
        if (headroom !== null) context.stdout.write(`${headroom.summary}\n`);
      },
    },
  );

  const { launch } = result;
  const where =
    launch.tier ?? `${launch.route.harness}:${launch.route.model}:${launch.route.effort}`;
  context.stdout.write(`${launch.key}: ${launch.kind} on ${where} - ${launch.prompt}\n`);
  return 0;
}

function parseIssue(value: string): number {
  if (!/^\d+$/.test(value) || Number(value) < 1) {
    throw new CphError(`the issue must be a positive number, not "${value}"`);
  }
  return Number(value);
}

function parseSize(value: string): Size {
  const size = SIZES[value.toLowerCase()];
  if (size === undefined) {
    throw new CphError(`--size must be s, m or l, not "${value}"`);
  }
  return size;
}

function parseChoice<T extends string>(value: string, choices: readonly T[], label: string): T {
  if ((choices as readonly string[]).includes(value)) {
    return value as T;
  }
  const listed = choices.length > 1 ? `${choices.slice(0, -1).join(', ')} or ${String(choices.at(-1))}` : choices.join('');
  throw new CphError(`${label} must be ${listed}, not "${value}"`);
}
