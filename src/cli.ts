#!/usr/bin/env node
import { runBackup } from './backup.js';
import { runCollect } from './collector.js';
import { configFromEnv } from './config.js';
import { runAbandon, runDone, runEscalate, runMark, type CommandContext } from './end-commands.js';
import { CphError } from './errors.js';
import { runGrade } from './grader.js';
import { runMain, VERSION } from './main.js';
import { runReport } from './report.js';
import { runSetup } from './setup.js';
import { runStart } from './start.js';
import { runStatusline } from './statusline.js';
import { resolveCphHome, storePaths } from './store.js';
import { runUi } from './ui.js';

const HELP = `cph — a model router for an AI coding workflow

Usage:
  cph ui [--port N] [--host ADDRESS] [--no-open] [--dev]
                        serve the page on localhost (default port 4747), and also on
                        --host for a phone over Tailscale, and open it; --dev serves
                        the checkout's web/ through Vite with hot reload
  cph start <issue> [--kind implement] [--size s|m|l]
            [--verifiable yes|no] [--tier name]
            [--route harness:model:effort] [--note text]
                        plan a session, then create its Orca worktree
  cph done              end this worktree's Attempt as done
  cph abandon [--blame route|spec|environment]
                        end this worktree's Attempt as abandoned
  cph escalate [--to tier] [--note text]
                        end this worktree's Attempt as escalated and start the next
                        Tier up (or --to a higher one) with the same kind
  cph mark <id> [--reason done|escalated|abandoned]
           [--blame route|spec|environment] [--note text]
                        record a correction to an Attempt's end
  cph collect [--all | --in-flight]
                        read the transcripts of every Attempt that isn't Settled
                        (--all re-collects them too; --in-flight reads only the
                        in-flight Attempts and Reviews, as cph ui's watcher does)
  cph grade [<id>]      collect, then give every Attempt that was escalated, abandoned or
                        merged (or just the one named) a Grader verdict (Sonnet via
                        \`claude -p\`), if it has none at the current prompt version
  cph report [--json] [--days N]
                        print what needs you, a Tier table and Review tables (last 7 days)
  cph statusline        Claude Code's status-line command: reads its JSON on stdin, records
                        the 5h and 7d quota and the session's cost to quota.jsonl and prints
                        a short status line
  cph backup            delete blobs no event references, then commit the store (a git
                        repo with a private remote) and push it; cph commits nowhere else
  cph setup             raise Claude Code's transcript retention (cleanupPeriodDays) to 365
  cph config [--json]   print the versioned Ladder and rule table
  cph paths [--json]    print where the event store lives
  cph --version         print the cph version
  cph help              print this help

The Orca command overrides point at \`cph-claude\` and \`cph-dsh\`, which launch the Route a
\`cph start\` planned and hand every other launch straight through.
`;

runMain(() => {
  const [command, ...rest] = process.argv.slice(2);
  const context: CommandContext = { env: process.env, cwd: process.cwd(), stdout: process.stdout, stderr: process.stderr };

  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP);
      return 0;

    case '--version':
    case '-v':
    case 'version':
      process.stdout.write(`${VERSION}\n`);
      return 0;

    case 'config': {
      const config = configFromEnv(process.env);
      process.stdout.write(`${JSON.stringify(config, null, rest.includes('--json') ? 0 : 2)}\n`);
      return 0;
    }

    case 'paths': {
      const paths = storePaths(resolveCphHome());
      process.stdout.write(`${JSON.stringify(paths, null, rest.includes('--json') ? 0 : 2)}\n`);
      return 0;
    }

    case 'ui':
      return runUi(rest, context);

    case 'backup':
      return runBackup(rest, context);

    case 'setup':
      return runSetup(rest, context);

    case 'start':
      return runStart(rest, context);

    case 'done':
      return runDone(rest, context);

    case 'abandon':
      return runAbandon(rest, context);

    case 'escalate':
      return runEscalate(rest, context);

    case 'mark':
      return runMark(rest, context);

    case 'collect':
      return runCollect(rest, context);

    case 'grade':
      return runGrade(rest, context);

    case 'report':
      return runReport(rest, context);

    case 'statusline':
      return runStatusline(rest, context);

    default:
      throw new CphError(`unknown command "${String(command)}"; run \`cph help\``);
  }
});
