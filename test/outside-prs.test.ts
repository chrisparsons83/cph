import assert from 'node:assert/strict';
import { test } from 'node:test';

import { outsidePrsFrom, outsidePrsQuery } from '../src/outside-prs.js';

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);

/** One search node, as GitHub gives it, with the human (`me`) as the viewer. */
function node(number: number, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: `PR ${number}`,
    url: `https://github.com/acme/widgets/pull/${number}`,
    isDraft: false,
    updatedAt: `2026-12-${String(10 + (number % 10)).padStart(2, '0')}T00:00:00Z`,
    additions: 10,
    deletions: 2,
    isCrossRepository: false,
    headRefName: `feature-${number}`,
    headRefOid: HEAD,
    repository: { nameWithOwner: 'acme/widgets' },
    author: { __typename: 'User', login: 'someone' },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    reviewRequests: { nodes: [] },
    reviews: { nodes: [] },
    ...patch,
  };
}

function review(state: string, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return { state, body: '', submittedAt: '2026-12-01T00:00:00Z', viewerDidAuthor: true, commit: { oid: HEAD }, ...patch };
}

function read(...nodes: Array<Record<string, unknown>>) {
  return outsidePrsFrom({ data: { viewer: { login: 'me' }, search: { issueCount: nodes.length, nodes } } }, new Date('2026-12-17T00:00:00Z'));
}

function groupOf(pr: Record<string, unknown>): string | undefined {
  return read(pr).prs[0]?.group;
}

test('the search asks for every open PR I did not write across the Projects, in one query', () => {
  const { search } = outsidePrsQuery(['acme/widgets', 'acme/gadgets']);
  assert.equal(search, 'is:pr is:open archived:false -author:@me repo:acme/widgets repo:acme/gadgets');
});

test('a PR I never reviewed, or only left an empty comment or a pending review on, needs review', () => {
  assert.equal(groupOf(node(1)), 'needs-review');
  assert.equal(groupOf(node(2, { reviews: { nodes: [review('COMMENTED', { body: '  ' })] } })), 'needs-review');
  const pending = read(node(3, { reviews: { nodes: [review('PENDING', { body: 'half done' })] } })).prs[0];
  assert.equal(pending?.group, 'needs-review');
  assert.equal(pending?.draftReview, true);
  assert.equal(pending?.verdict, null);
});

test("someone else's review never counts as mine", () => {
  assert.equal(groupOf(node(1, { reviews: { nodes: [review('APPROVED', { viewerDidAuthor: false })] } })), 'needs-review');
});

test('my counting review on the current head waits on the author, approvals included', () => {
  for (const counting of [review('APPROVED'), review('CHANGES_REQUESTED'), review('COMMENTED', { body: 'see inline' })]) {
    const pr = read(node(1, { reviews: { nodes: [counting] } })).prs[0];
    assert.equal(pr?.group, 'waiting', String(counting['state']));
    assert.equal(pr?.verdict, counting['state']);
    assert.equal(pr?.reviewed, true);
  }
});

test('a head that moved past my newest counting review, or a fresh request, needs review again', () => {
  const moved = node(1, { reviews: { nodes: [review('APPROVED', { commit: { oid: HEAD }, submittedAt: '2026-12-01T00:00:00Z' }), review('CHANGES_REQUESTED', { commit: { oid: OLD }, submittedAt: '2026-12-02T00:00:00Z' })] } });
  assert.equal(groupOf(moved), 'needs-review');
  const requested = read(
    node(2, {
      reviews: { nodes: [review('APPROVED')] },
      reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'me' } }] },
    }),
  ).prs[0];
  assert.equal(requested?.group, 'needs-review');
  assert.equal(requested?.requested, true);
  // An empty comment after the counting review on the new head doesn't count.
  const empty = node(3, { reviews: { nodes: [review('APPROVED', { commit: { oid: OLD } }), review('COMMENTED', { submittedAt: '2026-12-05T00:00:00Z' })] } });
  assert.equal(groupOf(empty), 'needs-review');
});

test('drafts and bots fold away whatever their review state', () => {
  assert.equal(groupOf(node(1, { isDraft: true })), 'drafts-and-bots');
  assert.equal(groupOf(node(2, { author: { __typename: 'Bot', login: 'dependabot' } })), 'drafts-and-bots');
  assert.equal(groupOf(node(3, { author: { __typename: 'User', login: 'renovate[bot]' } })), 'drafts-and-bots');
  const requestedBot = node(4, {
    author: { __typename: 'Bot', login: 'dependabot' },
    reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'me' } }] },
  });
  assert.equal(groupOf(requestedBot), 'drafts-and-bots');
});

test('needs review lists requested PRs first, then the oldest update first', () => {
  const requested = { reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'me' } }] } };
  const prs = read(
    node(1, { updatedAt: '2026-12-05T00:00:00Z' }),
    node(2, { updatedAt: '2026-12-01T00:00:00Z' }),
    node(3, { updatedAt: '2026-12-09T00:00:00Z', ...requested }),
    node(4, { updatedAt: '2026-12-03T00:00:00Z', ...requested }),
  ).prs;
  assert.deepEqual(prs.map((pr) => pr.number), [4, 3, 2, 1]);
});

test('each row carries what the page shows of it', () => {
  const [pr] = read(
    node(7, {
      isCrossRepository: true,
      additions: 120,
      deletions: 30,
      commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] },
    }),
  ).prs;
  assert.deepEqual(pr, {
    repo: 'acme/widgets',
    number: 7,
    title: 'PR 7',
    url: 'https://github.com/acme/widgets/pull/7',
    author: 'someone',
    bot: false,
    draft: false,
    additions: 120,
    deletions: 30,
    ci: 'FAILURE',
    updatedAt: '2026-12-17T00:00:00Z',
    headRef: 'feature-7',
    head: HEAD,
    fork: true,
    requested: false,
    draftReview: false,
    verdict: null,
    reviewed: false,
    group: 'needs-review',
  });
  // A PR with no CI has no rollup.
  assert.equal(read(node(8, { commits: { nodes: [{ commit: { statusCheckRollup: null } }] } })).prs[0]?.ci, null);
});

test('the read says how many matched, so a cut-off list can say so', () => {
  const result = outsidePrsFrom({ data: { viewer: { login: 'me' }, search: { issueCount: 55, nodes: [node(1)] } } }, new Date());
  assert.equal(result.total, 55);
  assert.equal(result.prs.length, 1);
});
