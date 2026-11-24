import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { createTestEnv } from './helpers/harness.js';

interface LadderTier {
  name: string;
  harness: string;
  model: string;
  effort: string;
}

interface ConfigFile {
  version: number;
  ladder: LadderTier[];
  rules: Record<string, string>;
  reviewRules: Record<string, string>;
  planning: { harness: string; model: string; effort: string };
  grader: { harness: string; model: string; effort: string };
  headroom: { hintAbovePct: number; hintWithinHours: number };
}

const EXPECTED_TIERS: LadderTier[] = [
  { name: 'flash-high', harness: 'dsh-tui', model: 'deepseek-flash', effort: 'high' },
  { name: 'haiku-high', harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' },
  { name: 'sonnet-high', harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' },
  { name: 'opus-medium', harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' },
  { name: 'opus-high', harness: 'claude-code', model: 'claude-opus-5-5', effort: 'high' },
];

test('cph config holds Ladder v1 and the Size x Verifiable table under one version', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const result = await env.runCli(['config', '--json']);
  assert.equal(result.code, 0, result.output);

  const config = JSON.parse(result.output) as ConfigFile;
  assert.equal(config.version, 1);
  assert.deepEqual(config.ladder, EXPECTED_TIERS);
  assert.deepEqual(config.rules, {
    'S:yes': 'flash-high',
    'S:no': 'haiku-high',
    'M:yes': 'haiku-high',
    'M:no': 'sonnet-high',
    'L:yes': 'sonnet-high',
    'L:no': 'opus-medium',
    unscored: 'sonnet-high',
  });
  assert.equal(config.grader.model, 'claude-sonnet-5-5');
  assert.deepEqual(config.planning, {
    harness: 'claude-code',
    model: 'claude-opus-5-5',
    effort: 'medium',
  });
  assert.ok(!Object.values(config.rules).includes('opus-high'));
});

test('cph config rejects a rule table that starts on opus-high', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const config = JSON.parse(readFileSync('config/cph.json', 'utf8')) as ConfigFile;
  config.rules['L:yes'] = 'opus-high';
  const path = join(env.root, 'config.json');
  writeFileSync(path, JSON.stringify(config));

  const result = await env.runCli(['config'], { env: { CPH_CONFIG: path } });
  assert.equal(result.code, 1);
  assert.match(result.output, /opus-high cannot be a starting Tier/);
});

test('cph config holds a Review rule table with the same keys as the build rule table', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const result = await env.runCli(['config', '--json']);
  assert.equal(result.code, 0, result.output);
  const config = JSON.parse(result.output) as ConfigFile;
  assert.deepEqual(Object.keys(config.reviewRules).sort(), Object.keys(config.rules).sort());
  const tiers = new Set(EXPECTED_TIERS.map((tier) => tier.name));
  for (const tier of Object.values(config.reviewRules)) {
    assert.ok(tiers.has(tier), `${tier} is on the Ladder`);
  }
});

test('cph config rejects aliases, unknown Tiers and bad efforts', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const cases: Array<{ name: string; mutate: (config: ConfigFile) => void; message: RegExp }> = [
    {
      name: 'alias model',
      mutate: (config) => {
        config.ladder[1] = { ...config.ladder[1]!, model: 'haiku' };
      },
      message: /alias/,
    },
    {
      name: 'unknown rule target',
      mutate: (config) => {
        config.rules['M:no'] = 'nope';
      },
      message: /unknown Tier "nope"/,
    },
    {
      name: 'unknown Review rule target',
      mutate: (config) => {
        config.reviewRules['L:no'] = 'gpt-high';
      },
      message: /reviewRules\.L:no names unknown Tier "gpt-high"/,
    },
    {
      name: 'missing Review rule',
      mutate: (config) => {
        delete config.reviewRules['unscored'];
      },
      message: /reviewRules\.unscored must name a Tier/,
    },
    {
      name: 'effort not supported by Claude',
      mutate: (config) => {
        config.ladder[2] = { ...config.ladder[2]!, effort: 'off' };
      },
      message: /effort must be one of/,
    },
    {
      name: 'Planning Route effort not supported by Claude',
      mutate: (config) => {
        config.planning = { ...config.planning, effort: 'off' };
      },
      message: /planning\.effort must be one of/,
    },
    {
      name: 'grader Route on the Ladder',
      mutate: (config) => {
        const { name: _name, ...route } = config.ladder[2]!;
        config.grader = route;
      },
      message: /grader must be an Off-Ladder Route; it matches the Tier sonnet-high/,
    },
    {
      name: 'grader Route on dsh',
      mutate: (config) => {
        config.grader = { harness: 'dsh-tui', model: 'deepseek-flash', effort: 'high' };
      },
      message: /grader\.harness must be claude-code/,
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async () => {
      const config = JSON.parse(readFileSync('config/cph.json', 'utf8')) as ConfigFile;
      item.mutate(config);
      const path = join(env.root, `bad-${item.name.replaceAll(' ', '-')}.json`);
      writeFileSync(path, JSON.stringify(config));

      const result = await env.runCli(['config'], { env: { CPH_CONFIG: path } });
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, item.message);
    });
  }
});

test('cph paths follows CPH_HOME, then XDG_DATA_HOME, then ~/.local/share', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const explicit = JSON.parse(
    (await env.runCli(['paths', '--json'], { env: { CPH_HOME: env.cphHome } })).output,
  ) as { home: string };
  assert.equal(explicit.home, env.cphHome);

  const xdg = join(env.root, 'xdg');
  const fromXdg = JSON.parse(
    (await env.runCli(['paths', '--json'], { env: { CPH_HOME: undefined, XDG_DATA_HOME: xdg } }))
      .output,
  ) as { home: string };
  assert.equal(fromXdg.home, join(xdg, 'cph'));

  const fromHome = JSON.parse(
    (
      await env.runCli(['paths', '--json'], {
        env: { CPH_HOME: undefined, XDG_DATA_HOME: undefined, HOME: env.home },
      })
    ).output,
  ) as { home: string };
  assert.equal(fromHome.home, join(env.home, '.local', 'share', 'cph'));
});

test('cph reports its version and refuses unknown commands', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const version = await env.runCli(['--version']);
  assert.equal(version.code, 0);
  const packageVersion = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string })
    .version;
  assert.equal(version.output.trim(), packageVersion);

  const unknown = await env.runCli(['nonsense']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.output, /unknown command "nonsense"/);
});
