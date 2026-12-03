import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { readIssuesByNumber } from '../src/issues.js';
import { createTestEnv, type TestEnv } from './helpers/harness.js';

function setup(t: TestContext): TestEnv {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  return env;
}

test('the batched lookup gives each issue what one gh issue view gave, plus its state, and leaves out the rest', (t) => {
  const env = setup(t);
  env.setClosedIssues([
    {
      number: 7,
      title: 'Closed by its merge',
      url: 'https://github.com/acme/widgets/issues/7',
      labels: [{ name: 'size:s' }, { name: 'verifiable:yes' }],
      parent: { number: 5 },
      blockedBy: { nodes: [{ number: 3, title: 'Issue 3', state: 'CLOSED' }], totalCount: 1 },
      closedByPullRequestsReferences: [{ number: 9, url: 'https://github.com/acme/widgets/pull/9' }],
      subIssuesSummary: { total: 3, completed: 2 },
    },
  ]);

  const issues = readIssuesByNumber('acme/widgets', [7, 8], env.env(), env.worktree);

  assert.deepEqual(issues.get(7), {
    number: 7,
    title: 'Closed by its merge',
    url: 'https://github.com/acme/widgets/issues/7',
    labels: ['size:s', 'verifiable:yes'],
    parent: 5,
    blockedBy: { nodes: [{ number: 3, title: 'Issue 3', state: 'CLOSED' }], totalCount: 1 },
    linkedPrs: [{ number: 9, url: 'https://github.com/acme/widgets/pull/9', title: null, state: null }],
    closedSubIssues: 2,
    state: 'CLOSED',
  });
  assert.equal(issues.has(8), false, 'an issue the batch cannot give is left out');
  const calls = env.logs('gh');
  assert.deepEqual(calls.map((call) => call.argv.slice(0, 2)), [['api', 'graphql']], 'one call for every number');
  assert.ok(calls[0]!.argv.includes('owner=acme') && calls[0]!.argv.includes('name=widgets'), 'the repo is passed as variables');
  const query = calls[0]!.argv.at(-1) ?? '';
  assert.match(query, /issue7: issue\(number: 7\)/);
  assert.match(query, /issue8: issue\(number: 8\)/);
  assert.match(query, /subIssuesSummary \{ completed \}/);
});

test('a batched lookup of no issues asks gh nothing', (t) => {
  const env = setup(t);

  assert.equal(readIssuesByNumber('acme/widgets', [], env.env(), env.worktree).size, 0);
  assert.deepEqual(env.logs('gh'), []);
});
