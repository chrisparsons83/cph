#!/usr/bin/env node
import { DEFAULT_CONFIG_PATH, loadConfig } from './config.js';
import { CphError } from './errors.js';
import { runMain, VERSION } from './main.js';
import { resolveCphHome, storePaths } from './store.js';

const HELP = `cph — a model router for an AI coding workflow

Usage:
  cph config [--json]   print the versioned Ladder and rule table
  cph paths [--json]    print where the event store lives
  cph --version         print the cph version
  cph help              print this help

The Orca command override points at \`cph-claude\`, which routes and logs a Build launch.
`;

runMain(() => {
  const [command, ...rest] = process.argv.slice(2);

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
      const path = process.env['CPH_CONFIG'] || DEFAULT_CONFIG_PATH;
      const config = loadConfig(path);
      process.stdout.write(`${JSON.stringify(config, null, rest.includes('--json') ? 0 : 2)}\n`);
      return 0;
    }

    case 'paths': {
      const paths = storePaths(resolveCphHome());
      process.stdout.write(`${JSON.stringify(paths, null, rest.includes('--json') ? 0 : 2)}\n`);
      return 0;
    }

    default:
      throw new CphError(`unknown command "${String(command)}"; run \`cph help\``);
  }
});
