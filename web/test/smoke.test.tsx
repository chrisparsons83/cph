import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { GithubStatus } from '../../src/gh.ts';
import type { QuotaReadout } from '../../src/quota.ts';
import type { VersionStatus } from '../../src/ui-update.ts';

import { registerDom, unregisterDom } from './dom.ts';

const BUILT_INDEX = fileURLToPath(new URL('../../dist/web/index.html', import.meta.url));

const SONNET = { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' };
const OPUS = { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' };
const FLASH = { harness: 'dsh-tui', model: 'deepseek-flash', effort: 'high' };
const LADDER = [
  { name: 'flash-high', route: FLASH },
  { name: 'haiku-high', route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' } },
  { name: 'sonnet-high', route: SONNET },
  { name: 'opus-medium', route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' } },
  { name: 'opus-high', route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'high' } },
];
const EFFORTS = { 'claude-code': ['low', 'medium', 'high', 'xhigh', 'max'], 'dsh-tui': ['off', 'low', 'high', 'max'] };

const HEADROOM = {
  sevenDay: { usedPct: 20, headroomPct: 80, resetsAt: '2026-11-24T10:00:00.000Z', hoursToReset: 10 },
  hint: true,
  summary: '7d Headroom 80% left, resets in 10h - consider a Claude Tier',
};

function stubPick(
  size: string | null,
  verifiable: boolean | null,
  defaultTier: { name: string; route: unknown },
  headroom: unknown = null,
) {
  return {
    score: { size, verifiable, source: size === null && verifiable === null ? 'default' : 'flag', unscored: size === null || verifiable === null },
    missing: { size: true, verifiable: true },
    defaultTier,
    ladder: LADDER,
    efforts: EFFORTS,
    headroom,
  };
}

const ZERO = { sevenDayPct: null, sevenDayMeasured: 0, deepseekUSD: 0, notionalCostUSD: 0, unpricedTokens: 0 };
const COUNTS = { attempts: 0, viaEscalation: 0, clean: 0, assisted: 0, failed: 0, done: 0, escalated: 0, abandoned: 0, open: 0, unmarked: 0, overrides: 0 };

/** A report model as /api/report answers, over `days`. */
function report(days: number) {
  const row = (name: string, model: string | null, patch: Record<string, unknown> = {}) => ({ name, model, ...ZERO, ...COUNTS, ...patch });
  return {
    window: { days, from: '2026-11-17T10:00:00.000Z', to: '2026-11-24T10:00:00.000Z' },
    ladderVersion: 3,
    priceTable: { version: 1, checkedOn: '2026-11-01' },
    needsYou: [
      { reason: 'unmarked', attempt: 'att_skip', ticket: 'acme/widgets#12', tier: 'sonnet-high', closedTab: false, endedAt: '2026-11-21T06:30:00.000Z', command: 'cph mark att_skip --reason <done|escalated|abandoned>' },
      { reason: 'review', attempt: 'att_2', ticket: 'acme/widgets#8', tier: 'haiku-high', closedTab: false, endedAt: '2026-11-21T09:30:00.000Z', command: 'cph ui' },
    ],
    disagreements: [{ attempt: 'att_3', ticket: 'acme/widgets#9', tier: 'haiku-high', run: 'run_3', grade: 'failed', gradeReason: 'escalated', graderGrade: 'assisted', graderReason: 'the escalation was premature' }],
    retroCandidates: [
      { attempt: 'att_9', ticket: 'acme/widgets#20', tier: 'flash-high', inferred: true, graderReason: 'tests hung on a port', transcripts: ['/home/me/.claude/projects/x/abc.jsonl'] },
      { attempt: 'att_3', ticket: 'acme/widgets#9', tier: 'haiku-high', inferred: false, graderReason: null, transcripts: [] },
    ],
    ungraded: 2,
    grader: { compared: 4, agreed: 3, agreementRate: 0.75, runs: 4, notionalCostUSD: 0.4, sevenDayPct: 1.5 },
    planning: { sessions: 2, byKind: { grill: 1, triage: 1, wayfinder: 0, diagnose: 0 }, tokens: 12000, notionalCostUSD: 1.25, sevenDayPct: null },
    retros: { sessions: 1, tokens: 3000, notionalCostUSD: 0.75, sevenDayPct: 0.5 },
    walkthroughs: { sessions: 2, tokens: 4000, notionalCostUSD: 1.5, sevenDayPct: 1 },
    tiers: [
      row('flash-high', 'deepseek-flash', { attempts: 1, escalated: 1, failed: 1, deepseekUSD: 1.2 }),
      row('sonnet-high', 'claude-sonnet-5-5', {
        attempts: 2,
        viaEscalation: 1,
        done: 1,
        clean: 1,
        notionalCostUSD: 2,
        sevenDayPct: days === 90 ? null : 3,
        sevenDayMeasured: days === 90 ? 0 : 1,
      }),
      row('opus-high', null),
    ],
    offLadder: [row('claude-code claude-sonnet-5-5 low', 'claude-sonnet-5-5', { attempts: 1, done: 1, overrides: 1 })],
    tickets: [
      {
        ticket: 'acme/widgets#7',
        title: 'Widgets need a lid',
        score: { size: 'S', verifiable: true, unscored: false },
        path: [
          { attempt: 'att_f', rowName: 'flash-high', grade: 'failed' },
          { attempt: 'att_s', rowName: 'sonnet-high', grade: 'clean' },
        ],
        attempts: 2,
        cost: { ...ZERO, deepseekUSD: 1.2, notionalCostUSD: 2.35, sevenDayPct: 3, sevenDayMeasured: 1 },
        parts: {
          planning: { ...ZERO, notionalCostUSD: 0.25 },
          attempts: { ...ZERO, deepseekUSD: 1.2, notionalCostUSD: 2, sevenDayPct: 3, sevenDayMeasured: 1 },
          reviews: { ...ZERO, notionalCostUSD: 0.1 },
        },
        winning: { attempt: 'att_s', rowName: 'sonnet-high', cost: { ...ZERO, notionalCostUSD: 2, sevenDayPct: 3, sevenDayMeasured: 1 } },
      },
      {
        ticket: 'acme/widgets#13',
        title: 'Mystery cost',
        score: { size: null, verifiable: null, unscored: true },
        path: [{ attempt: 'att_o', rowName: 'claude-code claude-sonnet-5-5 low', grade: null }],
        attempts: 1,
        cost: { ...ZERO, notionalCostUSD: 0.5 },
        parts: { planning: { ...ZERO }, attempts: { ...ZERO, notionalCostUSD: 0.5 }, reviews: { ...ZERO } },
        winning: null,
      },
      {
        ticket: 'acme/widgets#14',
        title: 'One Attempt',
        score: { size: 'S', verifiable: true, unscored: false },
        path: [{ attempt: 'att_14', rowName: 'sonnet-high', grade: 'clean' }],
        attempts: 1,
        cost: { ...ZERO, deepseekUSD: 0.5, notionalCostUSD: 1 },
        parts: { planning: { ...ZERO }, attempts: { ...ZERO, deepseekUSD: 0.5, notionalCostUSD: 1 }, reviews: { ...ZERO } },
        winning: { attempt: 'att_14', rowName: 'sonnet-high', cost: { ...ZERO, deepseekUSD: 0.5, notionalCostUSD: 1 } },
      },
    ],
    maps: [{ map: 'acme/widgets#500', title: 'Big map', sessions: 2, cost: { ...ZERO, sevenDayPct: 2, notionalCostUSD: 6 } }],
    reviewResults: [],
    reviewGrades: [],
  };
}

/** An Attempt with no Needs you line open. */
const NO_LINES = { disagreement: null, retroCandidate: null, awaitsGrading: false };

/** One Ticket as /api/ticket answers it: the board's fields plus its whole history. */
function detail(issue: number, title: string, stage: string, patch: Record<string, unknown> = {}) {
  return {
    ...ticket(issue, title, stage),
    onBoard: true,
    map: null,
    cost: { total: { ...ZERO }, planning: { ...ZERO }, attempts: { ...ZERO }, reviews: { ...ZERO } },
    planning: [],
    attempts: [],
    ...patch,
  };
}

const REVIEW_50 = {
  id: 'rev_50a',
  attempt: 'att_50a',
  tier: 'opus-medium',
  route: OPUS,
  open: false,
  startedAt: '2026-11-22T10:00:00.000Z',
  endedAt: '2026-11-22T10:12:00.000Z',
  elapsedMs: 12 * 60_000,
  grade: 'assisted',
  result: { fixed: 2, judgementCalls: 3, applied: 1 },
  finished: false,
};

/** Issue #50 as /api/ticket/issue answers: 150 comments, of which the newest 100 came back (two shown here). */
const ISSUE_50 = {
  number: 50,
  url: 'https://github.com/acme/widgets/issues/50',
  state: 'OPEN',
  bodyHTML: '<p>The widget needs a <strong>review</strong>.</p>',
  comments: [
    { author: 'alice', createdAt: '2026-11-20T10:00:00Z', url: 'https://github.com/acme/widgets/issues/50#issuecomment-1', bodyHTML: '<p>First thought</p>' },
    { author: null, createdAt: '2026-11-21T10:00:00Z', url: 'https://github.com/acme/widgets/issues/50#issuecomment-2', bodyHTML: '<p>Second thought</p>' },
  ],
  commentCount: 150,
  linkedPrs: [{ number: 62, title: 'Hand-made fix', url: 'https://github.com/acme/widgets/pull/62', state: 'MERGED' }],
  // #60 is the Attempt's PR, not linked as closing: its title still comes from GitHub.
  attemptPrs: [{ number: 60, title: 'Review the widget', url: 'https://github.com/acme/widgets/pull/60', state: 'OPEN' }],
};

/** Issue #6 with a long description and no comments. */
const ISSUE_6 = {
  number: 6,
  url: 'https://github.com/acme/widgets/issues/6',
  state: 'OPEN',
  bodyHTML: `<p>${'The knob falls off when turned. '.repeat(80)}</p>`,
  comments: [],
  commentCount: 0,
  linkedPrs: [],
  attemptPrs: [],
};

/** A Ticket whose older Attempt was reviewed and whose newer one is still waiting for its Review. */
const DETAIL_50 = detail(50, 'Waiting for a Review', 'in-review', {
  labels: ['ready-for-agent', 'size:s', 'verifiable:yes', 'bug'],
  score: { size: 'S', verifiable: true, unscored: false },
  startingTier: { name: 'flash-high', route: FLASH },
  blockers: { allClosed: false, open: [{ number: 3, title: 'Wiring' }] },
  path: [
    { attempt: 'att_50a', rowName: 'sonnet-high', grade: 'clean', endReason: 'done', open: false, needsMark: false },
    { attempt: 'att_50b', rowName: 'sonnet-high', grade: 'clean', endReason: 'done', open: false, needsMark: false },
  ],
  review: { attempt: 'att_50b', open: false, tier: null, route: null, available: true, reason: null },
  pr: { state: 'open', number: 60, url: 'https://github.com/acme/widgets/pull/60', mergedAt: null },
  needsYou: { unmarked: false, graderDisagreement: false, retroCandidate: true },
  cost: {
    total: { ...ZERO, notionalCostUSD: 2.1 },
    planning: { ...ZERO, notionalCostUSD: 0.4 },
    attempts: { ...ZERO, notionalCostUSD: 1.1 },
    reviews: { ...ZERO, notionalCostUSD: 0.6 },
  },
  planning: [
    {
      id: 'ses_50',
      kind: 'triage',
      startedAt: '2026-11-22T08:00:00.000Z',
      endedAt: '2026-11-22T08:20:00.000Z',
      cost: { ...ZERO, notionalCostUSD: 0.4 },
    },
  ],
  attempt: { ...over(50, 'done', null), id: 'att_50b' },
  attempts: [
    {
      ...over(50, 'done', 'the Attempt already has a Review'),
      id: 'att_50a',
      grade: 'clean',
      blame: 'route',
      elapsedMs: 20 * 60_000,
      pr: { state: 'open', number: 60, url: 'https://github.com/acme/widgets/pull/60', mergedAt: null },
      cost: { ...ZERO, notionalCostUSD: 0.5 },
      reviewRun: { ...REVIEW_50, cost: { ...ZERO, notionalCostUSD: 0.6 } },
      disagreement: { run: 'run_50', grade: 'clean', gradeReason: 'no hand commits, 1 follow-up turn', graderGrade: 'assisted', graderReason: 'the human pointed at the bug' },
      retroCandidate: { inferred: false, graderReason: 'the human pointed at the bug' },
      awaitsGrading: false,
    },
    {
      ...over(50, 'done', null),
      id: 'att_50b',
      grade: 'clean',
      elapsedMs: 30 * 60_000,
      pr: { state: 'open', number: 60, url: 'https://github.com/acme/widgets/pull/60', mergedAt: null },
      cost: { ...ZERO, notionalCostUSD: 0.6 },
      reviewRun: null,
      ...NO_LINES,
      awaitsGrading: true,
    },
  ],
});

/** A Ticket the board has long since dropped, with its history intact. */
const DETAIL_61 = detail(61, 'Merged long ago', 'merged', {
  stage: null,
  onBoard: false,
  labels: ['ready-for-agent', 'size:m', 'verifiable:yes'],
  pr: { state: 'merged', number: 65, url: 'https://github.com/acme/widgets/pull/65', mergedAt: '2026-11-01T08:00:00.000Z' },
  attempt: { ...over(61, 'done', 'the Attempt already has a Review'), id: 'att_61' },
  worktreeRemovedAt: '2026-11-02T08:00:00.000Z',
  attempts: [
    {
      ...over(61, 'done', 'the Attempt already has a Review'),
      id: 'att_61',
      grade: 'clean',
      elapsedMs: 4 * 60 * 60_000,
      pr: { state: 'merged', number: 65, url: 'https://github.com/acme/widgets/pull/65', mergedAt: '2026-11-01T08:00:00.000Z' },
      cost: { ...ZERO },
      reviewRun: null,
      ...NO_LINES,
    },
  ],
});

/** An Implementing Ticket whose Attempt is in flight. */
const DETAIL_40 = detail(40, 'Still being built', 'implementing', {
  elapsedMs: (2 * 60 + 5) * 60_000,
  attempt: acting(40),
  attempts: [{ ...acting(40, { finished: true }), grade: null, elapsedMs: (2 * 60 + 5) * 60_000, pr: null, cost: { ...ZERO }, reviewRun: null, ...NO_LINES }],
});

/** A Ticket whose Review is in flight and has said it is complete. */
const DETAIL_51 = detail(51, 'Under Review', 'in-review', {
  finished: true,
  attempt: over(51, 'done', 'the Attempt already has a Review'),
  attempts: [
    {
      ...over(51, 'done', 'the Attempt already has a Review'),
      grade: null,
      elapsedMs: 20 * 60_000,
      pr: null,
      cost: { ...ZERO },
      reviewRun: { ...REVIEW_50, id: 'rev_51', attempt: 'att_51', open: true, endedAt: null, grade: null, result: null, finished: true, cost: { ...ZERO } },
      ...NO_LINES,
    },
  ],
});

/** A Ready Ticket, so Implement can be started from its detail. */
const DETAIL_6 = detail(6, 'Knob falls off', 'ready', {
  labels: ['ready-for-agent', 'bug'],
  path: [step(6, { grade: 'failed', endReason: 'escalated' })],
  lastOutcome: 'escalated',
  needsYou: { unmarked: false, graderDisagreement: false, retroCandidate: true },
});

/** A Planning Ticket, with the Planning button on its detail page. */
const DETAIL_1 = detail(1, 'Odd crash', 'planning', { labels: ['needs-triage'] });

/** A Wayfinder ticket the board lists under its map, so it has no card of its own. */
const DETAIL_14 = detail(14, 'Pick a storage format', 'planning', { labels: ['wayfinder'], onBoard: true, map: 5 });

/** What /api/grading answers; POST /api/grade starts a run and a test ends it. */
let grading: { running: { attempt: string | null; attempts: number } | null; failed: { attempt: string | null; message: string } | null } = {
  running: null,
  failed: null,
};

/** The error POST /api/launch answers with, or null to launch. */
let launchError: string | null = null;

/** What POST /api/idea answers. */
let ideaReply: { status: number; body: unknown } = { status: 200, body: {} };

/** Bodies the page POSTed, in order. */
const posted: Array<{ path: string; body: unknown }> = [];

/** One Outside PR as /api/prs answers. */
function outsidePr(number: number, group: string, patch: Record<string, unknown> = {}) {
  return {
    repo: 'acme/widgets',
    number,
    title: `Their change ${number}`,
    url: `https://github.com/acme/widgets/pull/${number}`,
    author: 'teammate',
    bot: false,
    draft: false,
    additions: 12,
    deletions: 3,
    ci: 'SUCCESS',
    updatedAt: '2026-11-21T10:00:00.000Z',
    headRef: `feature-${number}`,
    head: 'f'.repeat(40),
    fork: false,
    requested: false,
    draftReview: false,
    verdict: null,
    reviewed: false,
    group,
    reviewing: false,
    ...patch,
  };
}

/** What /api/prs answers: two to review (one requested, one a fork I'm already reviewing), one waiting, one bot. */
const PRS_PAGE = {
  prs: [
    outsidePr(71, 'needs-review', { requested: true, draftReview: true }),
    outsidePr(72, 'needs-review', { fork: true, reviewing: true, reviewed: true, verdict: 'CHANGES_REQUESTED' }),
    outsidePr(73, 'waiting', { reviewed: true, verdict: 'APPROVED' }),
    outsidePr(74, 'drafts-and-bots', { bot: true, author: 'dependabot' }),
  ],
  counts: { 'needs-review': 2, waiting: 1, 'drafts-and-bots': 1 },
  total: 4,
  readAt: '2026-11-21T10:00:00.000Z',
  kept: [{ repo: 'acme/widgets', pr: 70, path: '/worktrees/walkthrough-70', reason: 'uncommitted changes' }],
};

const STUB_API: Record<string, unknown> = {
  '/api/pick?repo=acme%2Fwidgets&issue=6': stubPick(null, null, { name: 'sonnet-high', route: SONNET }),
  '/api/pick?repo=acme%2Fwidgets&issue=6&size=s': stubPick('S', null, { name: 'sonnet-high', route: SONNET }),
  '/api/pick?repo=acme%2Fwidgets&issue=6&size=s&verifiable=yes': stubPick('S', true, { name: 'flash-high', route: FLASH }, HEADROOM),
  '/api/pick?repo=acme%2Fwidgets&issue=4': stubPick('S', true, { name: 'flash-high', route: FLASH }, HEADROOM),
  '/api/projects': {
    projects: [
      { id: 'r1', name: 'widgets', repo: 'acme/widgets' },
      { id: 'r2', name: 'gadgets', repo: 'acme/gadgets' },
    ],
  },
  '/api/in-flight': {
    attempts: [
      {
        id: 'att_1',
        ticket: 'acme/widgets#7',
        repo: 'acme/widgets',
        issue: 7,
        kind: 'implement',
        tier: 'haiku-high',
        route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' },
        startedAt: '2026-11-21T10:00:00.000Z',
        worktree: '/worktrees/issue-7',
        endedAt: null,
        inFlight: true,
        endReason: null,
        review: { available: false, reason: "the Attempt's PR is merged" },
        escalation: { refused: null, tiers: ['sonnet-high', 'opus-medium', 'opus-high'] },
        needsMark: false,
        blame: null,
        note: null,
      },
      {
        id: 'att_top',
        ticket: 'acme/widgets#10',
        repo: 'acme/widgets',
        issue: 10,
        kind: 'implement',
        tier: 'opus-high',
        route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'high' },
        startedAt: '2026-11-21T11:00:00.000Z',
        worktree: '/worktrees/issue-10',
        endedAt: null,
        inFlight: true,
        endReason: null,
        review: { available: true, reason: null },
        escalation: { refused: 'opus-high is the top Tier; there is no higher Tier to escalate to', tiers: [] },
        finished: true,
        needsMark: false,
        blame: null,
        note: null,
      },
    ],
  },
  '/api/recent': {
    attempts: [
      {
        id: 'att_marked',
        ticket: 'acme/widgets#13',
        repo: 'acme/widgets',
        issue: 13,
        kind: 'implement',
        tier: 'haiku-high',
        route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' },
        startedAt: '2026-11-21T09:15:00.000Z',
        worktree: '/worktrees/issue-13',
        endedAt: null,
        inFlight: false,
        endReason: 'abandoned',
        review: { available: false, reason: 'the Attempt was abandoned' },
        escalation: null,
        needsMark: false,
        blame: 'spec',
        note: null,
      },
      {
        id: 'att_2',
        ticket: 'acme/widgets#8',
        repo: 'acme/widgets',
        issue: 8,
        kind: 'implement',
        tier: 'haiku-high',
        route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' },
        startedAt: '2026-11-21T09:00:00.000Z',
        worktree: '/worktrees/issue-8',
        endedAt: '2026-11-21T09:30:00.000Z',
        inFlight: false,
        endReason: 'done',
        review: { available: true, reason: null },
        escalation: null,
        needsMark: false,
        blame: null,
        note: null,
      },
      {
        id: 'att_3',
        ticket: 'acme/widgets#9',
        repo: 'acme/widgets',
        issue: 9,
        kind: 'implement',
        tier: 'haiku-high',
        route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' },
        startedAt: '2026-11-21T08:00:00.000Z',
        worktree: '/worktrees/issue-9',
        endedAt: '2026-11-21T08:30:00.000Z',
        inFlight: false,
        endReason: 'escalated',
        review: { available: false, reason: 'the Attempt was escalated' },
        escalation: null,
        needsMark: false,
        blame: null,
        note: null,
      },
      {
        id: 'att_closed',
        ticket: 'acme/widgets#11',
        repo: 'acme/widgets',
        issue: 11,
        kind: 'implement',
        tier: 'haiku-high',
        route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' },
        startedAt: '2026-11-21T07:00:00.000Z',
        worktree: '/worktrees/issue-11',
        endedAt: '2026-11-21T07:30:00.000Z',
        inFlight: false,
        endReason: null,
        review: { available: false, reason: 'the Attempt ended with no end reason; mark it done first' },
        escalation: null,
        needsMark: true,
        blame: null,
        note: null,
      },
      {
        id: 'att_skip',
        ticket: 'acme/widgets#12',
        repo: 'acme/widgets',
        issue: 12,
        kind: 'implement',
        tier: 'sonnet-high',
        route: SONNET,
        startedAt: '2026-11-21T06:00:00.000Z',
        worktree: '/worktrees/issue-12',
        endedAt: '2026-11-21T06:30:00.000Z',
        inFlight: false,
        endReason: null,
        review: { available: false, reason: 'the Attempt ended with no end reason; mark it done first' },
        escalation: null,
        needsMark: false,
        blame: null,
        note: null,
      },
    ],
  },
  '/api/report?days=7': report(7),
  '/api/report?days=30': report(30),
  '/api/report?days=90': report(90),
  '/api/review-pick?attempt=att_2': {
    attempt: 'att_2',
    score: { size: 'L', verifiable: false, source: 'label', unscored: false },
    pick: { name: 'opus-medium', route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' } },
    ladder: LADDER,
  },
  '/api/review-pick?attempt=att_50': {
    attempt: 'att_50',
    score: { size: 'S', verifiable: true, source: 'label', unscored: false },
    pick: { name: 'opus-medium', route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' } },
    ladder: LADDER,
  },
  '/api/prs': PRS_PAGE,
  '/api/board?repo=acme%2Fwidgets': board(null),
  '/api/board?repo=acme%2Fgadgets': { repo: 'acme/gadgets', asOf: null, tickets: [], containers: [], keptWorktrees: [] },
  '/api/ticket?repo=acme%2Fwidgets&issue=50': DETAIL_50,
  '/api/ticket/issue?repo=acme%2Fwidgets&issue=50': ISSUE_50,
  '/api/ticket/issue?repo=acme%2Fwidgets&issue=6': ISSUE_6,
  '/api/ticket?repo=acme%2Fwidgets&issue=61': DETAIL_61,
  '/api/ticket?repo=acme%2Fwidgets&issue=40': DETAIL_40,
  '/api/ticket?repo=acme%2Fwidgets&issue=51': DETAIL_51,
  '/api/ticket?repo=acme%2Fwidgets&issue=6': DETAIL_6,
  '/api/ticket?repo=acme%2Fwidgets&issue=1': DETAIL_1,
  '/api/ticket?repo=acme%2Fwidgets&issue=14': DETAIL_14,
  '/api/review-pick?attempt=att_40': {
    attempt: 'att_40',
    score: { size: 'S', verifiable: true, source: 'label', unscored: false },
    pick: { name: 'opus-medium', route: OPUS },
    ladder: LADDER,
  },
  '/api/review-pick?attempt=att_50b': {
    attempt: 'att_50b',
    score: { size: 'S', verifiable: true, source: 'label', unscored: false },
    pick: { name: 'opus-medium', route: OPUS },
    ladder: LADDER,
  },
};

function link(number: number, title: string, labels: string[] = []) {
  return { title, url: `https://github.com/acme/widgets/issues/${number}`, labels };
}

/** One Ticket as /api/board answers with it. */
function ticket(issue: number, title: string, stage: string, patch: Record<string, unknown> = {}) {
  return {
    key: `acme/widgets#${issue}`,
    repo: 'acme/widgets',
    issue,
    ...link(issue, title),
    stage,
    score: { size: null, verifiable: null, unscored: true },
    startingTier: { name: 'sonnet-high', route: SONNET },
    blockers: { allClosed: true, open: [] },
    path: [],
    review: null,
    pr: null,
    needsYou: { unmarked: false, graderDisagreement: false, retroCandidate: false },
    session: null,
    lastOutcome: null,
    enteredAt: null,
    elapsedMs: null,
    finished: false,
    attempt: null,
    worktreeKept: null,
    worktreeRemovable: false,
    worktreeRemovedAt: null,
    prLink: cardPrLink(patch['pr']),
    container: null,
    wayfinder: false,
    ...patch,
  };
}

/** The card's PR link a board read derives from the Attempt's PR, when a test gives one. */
function cardPrLink(pr: unknown): { number: number | null; url: string | null } | null {
  if (typeof pr !== 'object' || pr === null) return null;
  const { number, url } = pr as { number: number | null; url: string | null };
  return { number, url };
}

/** The Attempt a board card acts on: in flight on haiku-high unless patched. */
function acting(issue: number, patch: Record<string, unknown> = {}) {
  return {
    id: `att_${issue}`,
    ticket: `acme/widgets#${issue}`,
    repo: 'acme/widgets',
    issue,
    kind: 'implement',
    tier: 'haiku-high',
    route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' },
    startedAt: '2026-11-21T10:00:00.000Z',
    worktree: `/worktrees/issue-${issue}`,
    endedAt: null,
    inFlight: true,
    endReason: null,
    review: { available: true, reason: null },
    escalation: { refused: null, tiers: ['sonnet-high', 'opus-medium', 'opus-high'] },
    finished: false,
    needsMark: false,
    blame: null,
    note: null,
    ...patch,
  };
}

/** An ended Attempt as a board card acts on it. */
function over(issue: number, endReason: string | null, reason: string | null) {
  return acting(issue, {
    endedAt: '2026-11-21T10:30:00.000Z',
    inFlight: false,
    endReason,
    review: { available: reason === null, reason },
    escalation: null,
  });
}

/** One step of a Ticket's Attempt path. */
function step(issue: number, patch: Record<string, unknown> = {}) {
  return { attempt: `att_${issue}`, rowName: 'haiku-high', grade: null, endReason: 'done', open: false, needsMark: false, ...patch };
}

/** The Project board /api/board answers with, last observed at `asOf`. */
function board(asOf: string | null) {
  return {
    repo: 'acme/widgets',
    asOf,
    tickets: [
      ticket(1, 'Odd crash', 'planning'),
      ticket(2, 'Which colour?', 'planning', { ...link(2, 'Which colour?', ['needs-info']), session: 'triage' }),
      ticket(16, 'Orphaned question', 'planning', { ...link(16, 'Orphaned question', ['wayfinder:research']), wayfinder: true }),
      ticket(4, 'Add the knob', 'ready', {
        container: 30,
        score: { size: 'S', verifiable: true, unscored: false },
        startingTier: { name: 'flash-high', route: FLASH },
        // A hand-opened Linked PR: the card links it, and it stays Ready.
        prLink: { number: 80, url: 'https://github.com/acme/widgets/pull/80' },
      }),
      ticket(8, 'Paint the knob', 'ready', {
        container: 30,
        score: { size: 'S', verifiable: true, unscored: false },
        startingTier: { name: 'flash-high', route: FLASH },
        blockers: { allClosed: false, open: [{ number: 3, title: 'Wiring' }] },
      }),
      ticket(6, 'Knob falls off', 'ready', {
        container: 5,
        path: [{ attempt: 'att_k', rowName: 'haiku-high', grade: 'failed', endReason: 'escalated', open: false, needsMark: false }],
        lastOutcome: 'escalated',
        needsYou: { unmarked: false, graderDisagreement: false, retroCandidate: true },
      }),
      ticket(40, 'Still being built', 'implementing', {
        path: [step(40, { endReason: null, open: true })],
        elapsedMs: (2 * 60 + 5) * 60_000,
        attempt: acting(40),
      }),
      ticket(41, 'At the top', 'implementing', {
        path: [step(41, { rowName: 'claude-code claude-opus-5-5 max', endReason: null, open: true })],
        elapsedMs: 30_000,
        finished: true,
        attempt: acting(41, {
          tier: null,
          route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'max' },
          escalation: { refused: 'Attempt att_41 ran an Off-Ladder Route, which has no Tier to escalate from', tiers: [] },
        }),
      }),
      ticket(50, 'Waiting for a Review', 'in-review', {
        path: [step(50, { grade: 'clean' })],
        pr: { state: 'open', number: 60, url: 'https://github.com/acme/widgets/pull/60', mergedAt: null },
        attempt: over(50, 'done', null),
      }),
      ticket(51, 'Under Review', 'in-review', {
        path: [step(51)],
        review: {
          attempt: 'att_51',
          open: true,
          tier: 'opus-medium',
          route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' },
          available: false,
          reason: 'the Attempt already has a Review',
        },
        elapsedMs: (3 * 24 * 60 + 4 * 60) * 60_000,
        finished: true,
        attempt: over(51, 'done', 'the Attempt already has a Review'),
      }),
      ticket(52, 'Tab was closed', 'in-review', {
        path: [step(52, { endReason: null, needsMark: true })],
        needsYou: { unmarked: true, graderDisagreement: false, retroCandidate: false },
        attempt: over(52, null, 'the Attempt ended with no end reason; mark it done first'),
      }),
      ticket(53, 'Where is the PR', 'in-review', {
        path: [step(53)],
        attempt: over(53, 'done', 'the Attempt already has a Review'),
      }),
      ticket(60, 'Ready to merge', 'pr-open', {
        path: [step(60, { grade: 'clean' })],
        pr: { state: 'open', number: 64, url: 'https://github.com/acme/widgets/pull/64', mergedAt: null },
        enteredAt: '2026-11-23T10:00:00.000Z',
        needsYou: { unmarked: false, graderDisagreement: true, retroCandidate: false },
        attempt: over(60, 'done', 'the Attempt already has a Review'),
      }),
      ticket(61, 'Merged yesterday', 'merged', {
        container: 31,
        score: { size: 'S', verifiable: true, unscored: false },
        path: [step(61, { grade: 'clean' })],
        pr: { state: 'merged', number: 65, url: 'https://github.com/acme/widgets/pull/65', mergedAt: '2026-11-23T08:00:00.000Z' },
        enteredAt: '2026-11-23T08:00:00.000Z',
        needsYou: { unmarked: true, graderDisagreement: false, retroCandidate: false },
        attempt: over(61, 'done', 'the Attempt already has a Review'),
        worktreeKept: 'uncommitted changes',
        worktreeRemovable: true,
      }),
    ],
    containers: [
      { kind: 'spec', number: 31, ...link(31, 'Shipped spec', ['spec']), session: null, closed: 4, subIssues: [], children: [] },
      { kind: 'spec', number: 30, ...link(30, 'Knobs spec', ['spec']), session: null, closed: 0, subIssues: [], children: [] },
      {
        kind: 'map',
        number: 5,
        ...link(5, 'Widget roadmap', ['wayfinder:map']),
        session: 'grill',
        closed: 3,
        // GitHub's sub-issue order, which is not issue-number order.
        subIssues: [15, 6, 14, 9],
        children: [
          { number: 9, ...link(9, 'Which knob shape?', ['wayfinder:grilling']), session: 'grill', blockers: { allClosed: true, open: [] } },
          { number: 14, ...link(14, 'Which dial?', ['wayfinder:research']), session: null, blockers: { allClosed: true, open: [] } },
          {
            number: 15,
            ...link(15, 'Which finish?', ['wayfinder:research']),
            session: null,
            blockers: { allClosed: false, open: [{ number: 9, title: 'Which knob shape?' }] },
          },
        ],
      },
    ],
    keptWorktrees: [] as Array<{ issue: number; title: string; url: string; reason: string }>,
  };
}

/** What /api/version answers; left null, it isn't stubbed, as for a page with no supervisor. */
let versionStatus: VersionStatus | null = null;

/** What /api/quota answers: null, as with no quota samples, unless a test sets it. */
let quotaReadout: QuotaReadout | null = null;

/** What /api/github answers: cph's calls this hour and GitHub's budget, unless a test says GitHub is being left alone. */
let githubStatus: GithubStatus = { calls: 12, remaining: 3400, limit: 5000, resetAt: null, blockedUntil: null };

/** What /api/changes answers; a test moves it to stand for a change in the store. */
let revision = 'rev-1';

/** Answers that tests change as they run, read when the page asks. */
const LIVE_STUBS: Record<string, () => unknown> = {
  '/api/changes': () => ({ revision }),
  '/api/grading': () => grading,
  '/api/version': () => versionStatus ?? undefined,
  '/api/quota': () => ({ readout: quotaReadout }),
  '/api/github': () => githubStatus,
};

/** Paths the page fetched with GET, in order. */
const fetched: string[] = [];

before(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  registerDom();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : input.url;
    if (init?.method === 'POST') {
      const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
      posted.push({ path, body: sent });
      if (path === '/api/launch' && launchError !== null) {
        return new Response(JSON.stringify({ error: launchError }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/idea') {
        return new Response(JSON.stringify(ideaReply.body), { status: ideaReply.status, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/planning') {
        const button = String(sent['button']);
        const kind = button === 'grill-issue' ? 'grill' : button;
        const prompt =
          button === 'triage'
            ? sent['issue'] == null
              ? '/triage'
              : `/triage ${String(sent['issue'])}`
            : button === 'wayfinder'
              ? `/wayfinder ${String(sent['issue'])}`
              : button === 'diagnose'
                ? `/diagnose-to-ticket ${String(sent['issue'])}`
                : `/grill-with-docs ${String(sent['issue'])}`;
        const planning = { kind, repo: sent['repo'], issue: sent['issue'] ?? null, route: SONNET, prompt };
        return new Response(JSON.stringify(planning), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/score') {
        return new Response(JSON.stringify(sent), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/grade') {
        const attempt = (sent['attempt'] as string | undefined) ?? null;
        grading = { running: { attempt, attempts: attempt === null ? 2 : 1 }, failed: null };
        return new Response(JSON.stringify(grading), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/retro' || path === '/api/retro/skip' || path === '/api/ruling') {
        return new Response(JSON.stringify({ attempt: sent['attempt'], route: SONNET, prompt: '/retro' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/end' || path === '/api/mark') {
        return new Response(JSON.stringify({ attempt: sent['attempt'], reason: sent['reason'] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/escalate') {
        const reply = { attempt: sent['attempt'], fromTier: 'haiku-high', toTier: sent['to'] ?? 'sonnet-high', key: 'acme/widgets#7' };
        return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/board/refresh') {
        const asOf = new Date(Date.now() - 5 * 60_000).toISOString();
        return new Response(JSON.stringify(board(asOf)), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/prs/review') {
        const walkthrough = { repo: sent['repo'], pr: sent['pr'], route: SONNET, prompt: `/review-pr ${String(sent['pr'])}` };
        return new Response(JSON.stringify(walkthrough), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/prs/refresh' || path === '/api/prs/worktree/remove') {
        return new Response(JSON.stringify(path === '/api/prs/refresh' ? PRS_PAGE : { removed: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/review') {
        const review = { attempt: sent['attempt'], tier: sent['tier'] ?? 'opus-medium', route: SONNET, override: sent['tier'] != null, prompt: '/review 8' };
        return new Response(JSON.stringify(review), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const reply = { key: `acme/widgets#${String(sent['issue'])}`, kind: sent['kind'], tier: 'flash-high', route: FLASH, tags: [], prompt: `/implement ${String(sent['issue'])}` };
      return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    fetched.push(path);
    const live = LIVE_STUBS[path];
    const body = live === undefined ? STUB_API[path] : live();
    return new Response(JSON.stringify(body ?? { error: `no stub for ${path}` }), {
      status: body === undefined ? 404 : 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
});

after(async () => {
  await unregisterDom();
});

async function waitForText(text: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!document.body.textContent?.includes(text)) {
    if (Date.now() > deadline) {
      throw new Error(`"${text}" never rendered; page text: ${document.body.textContent ?? ''}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out: ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('the front end builds into dist/web for cph ui to serve', () => {
  assert.ok(existsSync(BUILT_INDEX), 'vite build wrote dist/web/index.html');
  assert.match(readFileSync(BUILT_INDEX, 'utf8'), /<script type="module"[^>]+src="\/assets\/[^"]+\.js"/);
});

test('the built page loads one CSS entry instead of an inline style block', () => {
  const html = readFileSync(BUILT_INDEX, 'utf8');
  assert.doesNotMatch(html, /<style[\s>]/, 'index.html has no inline style block');
  assert.match(html, /<link rel="stylesheet"[^>]+href="\/assets\/[^"]+\.css"/, 'the build emits a stylesheet link');
});

test('the Report keeps every table in its own horizontal scroll container', async () => {
  const page = await renderAt('/report', 'Ladder v3');
  const tables = [...page.container.querySelectorAll('table')];
  assert.ok(tables.some((table) => table.classList.contains('tiers')), 'the Tier table rendered');
  for (const table of tables) {
    const scroll = table.parentElement;
    assert.ok(scroll, `${table.className} has a parent element`);
    assert.ok(scroll.classList.contains('table-scroll'), `${table.className} sits in its own scroll container`);
    assert.ok(scroll.classList.contains('overflow-x-auto'), `${table.className} scrolls sideways instead of the document`);
  }
  await page.unmount();
});

test('the page renders the project picker, the board and the in-flight list from the API', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  const { createMemoryHistory } = await import('@tanstack/react-router');
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { App, createAppRouter } = await import('../src/app.tsx');

  const container = document.createElement('div');
  document.body.append(container);
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/projects/acme/widgets'] }));
  const root = createRoot(container);
  await act(async () => {
    root.render(<App router={router} queryClient={new QueryClient({ defaultOptions: { queries: { retry: false } } })} />);
  });

  await waitForText('#4 Add the knob');
  const text = document.body.textContent ?? '';
  for (const expected of ['Planning', 'Ready', 'flash-high', 'blocked by #3', 'All Tickets', '#1 Odd crash', 'Other Tickets', 'In flight', 'acme/widgets#7']) {
    assert.ok(text.includes(expected), `page shows "${expected}"; page text: ${text}`);
  }
  const options = [...document.querySelectorAll('select[aria-label="Project"] option')].map((option) => option.textContent);
  assert.deepEqual(options.slice(1), ['widgets', 'gadgets']);
  assert.equal(document.querySelector<HTMLSelectElement>('select[aria-label="Project"]')?.value, 'acme/widgets');

  await act(async () => root.unmount());
});

async function renderProject() {
  const { QueryClient } = await import('@tanstack/react-query');
  const { createMemoryHistory } = await import('@tanstack/react-router');
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { App, createAppRouter } = await import('../src/app.tsx');

  const container = document.createElement('div');
  document.body.append(container);
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/projects/acme/widgets'] }));
  const root = createRoot(container);
  await act(async () => {
    root.render(<App router={router} queryClient={new QueryClient({ defaultOptions: { queries: { retry: false } } })} />);
  });
  await waitForText('#6 Knob falls off');
  return {
    container,
    async act(action: () => void) {
      await act(async () => action());
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

/** A rendered page, enough for the menu helpers below. */
interface Page {
  container: HTMLElement;
  act(action: () => void): Promise<void>;
  unmount(): Promise<void>;
}

function menuItems(container: Element): string[] {
  return [...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent ?? '');
}

function menuItem(container: Element, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => item.textContent === label || item.getAttribute('aria-label') === label,
  );
  assert.ok(found, `the open menu has a "${label}" item`);
  return found;
}

/** A card's stage button, or the one in a Ticket detail's Actions section; null when there is none. */
function stageGroup(scope: Element, issue: number): Element | null {
  return scope.querySelector(`[role="group"][aria-label="Actions for #${issue}"]`);
}

/** Opens a stage button's chevron dropdown, if it has one, and leaves it open. */
async function openMore(page: Page, group: Element, issue: number): Promise<boolean> {
  const chevron = group.querySelector<HTMLButtonElement>(`button[aria-label="More actions for #${issue}"]`);
  if (chevron === null) return false;
  if (chevron.getAttribute('aria-expanded') !== 'true') await page.act(() => chevron.click());
  return true;
}

/** What a stage button offers: its main action, and the chevron's items, or null with no chevron. */
async function offered(page: Page, scope: Element, issue: number): Promise<{ main: string; more: string[] | null } | null> {
  const group = stageGroup(scope, issue);
  if (group === null) return null;
  const main = found(group, '[data-main-action]').textContent ?? '';
  return { main, more: (await openMore(page, group, issue)) ? menuItems(group) : null };
}

/** One action of a card's stage button, whether it is the main one or behind the chevron. */
async function button(page: Page, container: HTMLElement, issue: number, label: string): Promise<HTMLButtonElement> {
  const card = found(container, `[data-issue="${issue}"], [data-ticket="${issue}"]`);
  const group = stageGroup(card, issue);
  assert.ok(group, `issue ${issue} has a stage button`);
  const main = found(group, '[data-main-action]') as HTMLButtonElement;
  if (main.textContent === label) return main;
  assert.ok(await openMore(page, group, issue), `issue ${issue}'s button has a chevron`);
  return menuItem(group, label);
}

async function chooseAction(page: Page, container: HTMLElement, issue: number, label: string): Promise<void> {
  const item = await button(page, container, issue, label);
  await page.act(() => item.click());
}

function control<T extends HTMLElement>(container: Element, label: string): T {
  const found = container.querySelector<T>(`[aria-label="${label}"]`);
  assert.ok(found, `the launch panel has a ${label} control`);
  return found;
}

function choose(element: HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = Object.getPrototypeOf(element) as object;
  Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value);
  element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}

/** The stage table of #136, over the board fixture's Tickets. */
const STAGE_BUTTONS: Array<[number, string, { main: string; more: string[] | null } | null]> = [
  [1, 'Planning', { main: 'Grill', more: ['Triage', 'Diagnose', 'Send to wayfinder'] }],
  [4, 'Ready', { main: 'Implement', more: ['Implement on…'] }],
  [6, 'Ready, Unscored', { main: 'Implement', more: null }],
  [40, 'Implementing', { main: 'Review', more: ['Done', 'Escalate', 'Abandon', 'Mark'] }],
  [50, 'In review', { main: 'Review', more: null }],
  [51, 'In review with a Review in flight', null],
  [52, 'In review, unmarked', { main: 'Mark', more: null }],
  [60, 'PR open', { main: 'Open PR', more: ['Mark'] }],
  [61, 'Merged and scored', null],
];

test("each Ticket stage's card shows exactly its main action and chevron items", async () => {
  const page = await renderProject();
  for (const [issue, stage, expected] of STAGE_BUTTONS) {
    // All leaves out Merged, so the rail is narrowed to it for the Merged card.
    if (stage.startsWith('Merged')) await pickStage(page, 'Merged');
    const card = found(page.container, `[data-issue="${issue}"]`);
    assert.deepEqual(await offered(page, card, issue), expected, `#${issue}, ${stage}`);
    assert.equal(card.querySelectorAll('[aria-haspopup="menu"]').length, expected?.more == null ? 0 : 1, `#${issue} has one menu at most`);
  }
  await page.unmount();
});

test('the Ticket detail shows the same stage button as the card, for every stage', async () => {
  for (const [issue, stage, expected] of STAGE_BUTTONS) {
    const card = board(null).tickets.find((item) => item.issue === issue)!;
    const path = `/api/ticket?repo=acme%2Fwidgets&issue=${issue}`;
    const stubbed = STUB_API[path];
    STUB_API[path] = detail(issue, card.title, card.stage, card);
    try {
      const page = await renderTicket(`/projects/acme/widgets/tickets/${issue}`, issue, card.title);
      const actions = found(page.container, 'section[aria-label="Actions"]');
      assert.deepEqual(await offered(page, actions, issue), expected, `#${issue}, ${stage}`);
      await page.unmount();
    } finally {
      if (stubbed === undefined) delete STUB_API[path];
      else STUB_API[path] = stubbed;
    }
  }
});

/** Runs `run` with the board answering one Ticket patched, then puts the fixture back. */
async function withCard(issue: number, patch: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
  const path = '/api/board?repo=acme%2Fwidgets';
  const stubbed = STUB_API[path];
  const base = board(null);
  STUB_API[path] = { ...base, tickets: base.tickets.map((item) => (item.issue === issue ? { ...item, ...patch } : item)) };
  try {
    await run();
  } finally {
    STUB_API[path] = stubbed;
  }
}

test('Score on an Unscored Merged card writes both scores, pre-filled with what the issue has', async () => {
  posted.length = 0;
  await withCard(61, { score: { size: 'M', verifiable: null, unscored: true } }, async () => {
    const page = await renderProject();
    await pickStage(page, 'Merged');
    const card = found(page.container, '[data-issue="61"]');
    assert.deepEqual(await offered(page, card, 61), { main: 'Score', more: null });

    await chooseAction(page, page.container, 61, 'Score');
    assert.equal(control<HTMLSelectElement>(card, 'Size').value, 'm');
    assert.equal(control<HTMLSelectElement>(card, 'Verifiable').value, '');
    assert.equal(control<HTMLButtonElement>(card, 'Save score').disabled, true, 'both inputs are needed');

    await page.act(() => choose(control(card, 'Verifiable'), 'no'));
    // The board read that follows finds the labels written.
    const scored = board(null);
    STUB_API['/api/board?repo=acme%2Fwidgets'] = scored;
    await page.act(() => control<HTMLButtonElement>(card, 'Save score').click());
    await until(() => stageGroup(found(page.container, '[data-issue="61"]'), 61) === null, 'the scored card has no button');
    assert.equal(page.container.querySelector('[data-issue="61"] [aria-label="Save score"]'), null);
    await page.unmount();
  });
  assert.deepEqual(posted, [{ path: '/api/score', body: { repo: 'acme/widgets', issue: 61, size: 'M', verifiable: false } }]);
});

test('the Ticket detail offers Score for an Unscored merged Ticket that is off the board', async () => {
  posted.length = 0;
  const path = '/api/ticket?repo=acme%2Fwidgets&issue=61';
  const stubbed = STUB_API[path];
  STUB_API[path] = { ...DETAIL_61, score: { size: null, verifiable: true, unscored: true } };
  try {
    const page = await renderTicket('/projects/acme/widgets/tickets/61', 61, 'Merged long ago');
    await chooseAction(page, page.container, 61, 'Score');
    assert.equal(control<HTMLSelectElement>(page.container, 'Verifiable').value, 'yes');
    await page.act(() => choose(control(page.container, 'Size'), 'l'));
    await page.act(() => control<HTMLButtonElement>(page.container, 'Save score').click());
    await until(() => posted.length === 1, 'the score is sent');
    assert.deepEqual(posted, [{ path: '/api/score', body: { repo: 'acme/widgets', issue: 61, size: 'L', verifiable: true } }]);
    await page.unmount();
  } finally {
    STUB_API[path] = stubbed;
  }
});

test('Open PR is a link to the PR, opened in a new tab', async () => {
  const page = await renderProject();
  const link = await button(page, page.container, 60, 'Open PR');
  assert.equal(link.tagName, 'A');
  assert.equal(link.getAttribute('href'), 'https://github.com/acme/widgets/pull/64');
  assert.equal(link.getAttribute('target'), '_blank');
  await page.unmount();
});

test('the launch view asks for missing scores, follows the pick and launches', async () => {
  posted.length = 0;
  const page = await renderProject();

  await chooseAction(page, page.container, 6, 'Implement');
  await waitForText('Starts on sonnet-high');
  assert.ok(!page.container.textContent?.includes('Headroom'), 'a Claude pick shows no Headroom');
  await page.act(() => choose(control(page.container, 'Size'), 's'));
  await page.act(() => choose(control(page.container, 'Verifiable'), 'yes'));
  await waitForText('Starts on flash-high');
  await waitForText('7d Headroom 80% left, resets in 10h - consider a Claude Tier');
  assert.equal(control<HTMLSelectElement>(page.container, 'Route').value, 'flash-high', 'the Route follows the pick');

  await page.act(() => control<HTMLButtonElement>(page.container, 'Launch').click());
  await waitForText('Opening in Orca');
  assert.deepEqual(posted, [
    { path: '/api/launch', body: { repo: 'acme/widgets', issue: 6, kind: 'implement', size: 'S', verifiable: true, tier: null, route: null } },
  ]);
  await page.unmount();
});

test('the launch view sends an Override Tier or an Off-Ladder Route', async () => {
  posted.length = 0;
  const page = await renderProject();

  await chooseAction(page, page.container, 6, 'Implement');
  await waitForText('Starts on sonnet-high');
  await page.act(() => choose(control(page.container, 'Route'), 'opus-medium'));
  await page.act(() => control<HTMLButtonElement>(page.container, 'Launch').click());
  await waitForText('Opening in Orca');

  await chooseAction(page, page.container, 6, 'Implement');
  await waitForText('Starts on sonnet-high');
  await page.act(() => choose(control(page.container, 'Route'), 'off-ladder'));
  await page.act(() => choose(control(page.container, 'Harness'), 'dsh-tui'));
  await page.act(() => choose(control(page.container, 'Model'), 'deepseek-flash'));
  await page.act(() => choose(control(page.container, 'Effort'), 'max'));
  await page.act(() => control<HTMLButtonElement>(page.container, 'Launch').click());
  await waitForText('Opening in Orca');

  assert.deepEqual(
    posted.map((entry) => entry.body),
    [
      { repo: 'acme/widgets', issue: 6, kind: 'implement', size: null, verifiable: null, tier: 'opus-medium', route: null },
      { repo: 'acme/widgets', issue: 6, kind: 'implement', size: null, verifiable: null, tier: null, route: { harness: 'dsh-tui', model: 'deepseek-flash', effort: 'max' } },
    ],
  );
  await page.unmount();
});

test('Implement on a scored Ready card launches at once on the Starting Tier, and Implement on… opens the form', async () => {
  posted.length = 0;
  const page = await renderProject();
  const card = found(page.container, '[data-issue="4"]');

  await chooseAction(page, page.container, 4, 'Implement');
  await waitForText('Implement acme/widgets#4 on flash-high. Opening in Orca');
  assert.equal(card.querySelector('[aria-label="Launch"]'), null, 'no form opens');
  assert.deepEqual(posted, [
    { path: '/api/launch', body: { repo: 'acme/widgets', issue: 4, kind: 'implement', size: null, verifiable: null, tier: null, route: null } },
  ]);

  await chooseAction(page, page.container, 4, 'Implement on…');
  await waitForText('Starts on flash-high');
  assert.ok(card.querySelector('[aria-label="Route"]'), 'Implement on… opens the launch form');
  assert.equal(posted.length, 1, 'opening the form sends nothing');
  await page.unmount();
});

test('a failed immediate Implement shows its error on the card', async () => {
  posted.length = 0;
  launchError = 'acme/widgets is not one of Orca\'s repos';
  try {
    const page = await renderProject();
    await chooseAction(page, page.container, 4, 'Implement');
    await until(() => found(page.container, '[data-issue="4"]').textContent?.includes("not one of Orca's repos") === true, 'the error is on the card');
    assert.ok(!page.container.textContent?.includes('Opening in Orca'));
    await page.unmount();
  } finally {
    launchError = null;
  }
});

/** Opens an Attempt row's action menu and leaves it open. */
async function attemptMenu(page: Page, container: HTMLElement, attempt: string): Promise<Element> {
  const row = found(container, `[data-attempt="${attempt}"]`);
  const trigger = row.querySelector<HTMLButtonElement>('button[aria-label^="Actions for "]');
  assert.ok(trigger, `Attempt ${attempt} has an action menu`);
  if (trigger.getAttribute('aria-expanded') !== 'true') await page.act(() => trigger.click());
  return row;
}

async function attemptButton(page: Page, container: HTMLElement, attempt: string, label = 'Review'): Promise<HTMLButtonElement> {
  const row = await attemptMenu(page, container, attempt);
  return menuItem(row, label);
}

async function chooseAttemptAction(page: Page, container: HTMLElement, attempt: string, label: string): Promise<void> {
  const item = await attemptButton(page, container, attempt, label);
  await page.act(() => item.click());
}

test('only a reviewable Attempt has an enabled Review button; the others say why not', async () => {
  const project = await renderProject();
  await waitForText('acme/widgets#7');
  assert.equal((await attemptButton(project, project.container, 'att_1')).disabled, true);
  assert.ok(project.container.querySelector('[data-attempt="att_1"]')?.textContent?.includes("the Attempt's PR is merged"));
  await project.unmount();

  const recent = await renderAt('/recent', 'acme/widgets#8');
  assert.equal((await attemptButton(recent, recent.container, 'att_2')).disabled, false);
  assert.equal((await attemptButton(recent, recent.container, 'att_3')).disabled, true);
  assert.ok(recent.container.querySelector('[data-attempt="att_3"]')?.textContent?.includes('the Attempt was escalated'));
  await recent.unmount();
});

test('the Review view shows the Router\'s Review pick and launches with an Override', async () => {
  posted.length = 0;
  const page = await renderAt('/recent', 'acme/widgets#8');

  await chooseAttemptAction(page, page.container, 'att_2', 'Review');
  await waitForText('Router picks opus-medium');
  assert.equal(control<HTMLSelectElement>(page.container, 'Review Tier').value, 'opus-medium');
  await page.act(() => control<HTMLButtonElement>(page.container, 'Launch Review').click());
  await waitForText('Opening in Orca');

  await chooseAttemptAction(page, page.container, 'att_2', 'Review');
  await waitForText('Router picks opus-medium');
  await page.act(() => choose(control(page.container, 'Review Tier'), 'sonnet-high'));
  await page.act(() => control<HTMLButtonElement>(page.container, 'Launch Review').click());
  await waitForText('Opening in Orca');

  assert.deepEqual(posted, [
    { path: '/api/review', body: { attempt: 'att_2', tier: null } },
    { path: '/api/review', body: { attempt: 'att_2', tier: 'sonnet-high' } },
  ]);
  await page.unmount();
});

function labelled(container: HTMLElement, label: string): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  assert.ok(found, `the page has a "${label}" button`);
  return found;
}

test('the Planning buttons start Triage queue, Triage on an issue and Grill on a wayfinder ticket', async () => {
  posted.length = 0;
  const page = await renderProject();
  await waitForText('#1 Odd crash');

  await page.act(() => labelled(page.container, 'Triage queue').click());
  await waitForText('Opening in Orca');
  await chooseAction(page, page.container, 1, 'Triage');
  await waitForText('Opening in Orca');
  await page.unmount();

  const board = await renderProject();
  await board.act(() => labelled(board.container, 'Grill #14').click());
  await waitForText('Opening in Orca');
  await board.unmount();

  assert.deepEqual(posted, [
    { path: '/api/planning', body: { button: 'triage', repo: 'acme/widgets' } },
    { path: '/api/planning', body: { button: 'triage', repo: 'acme/widgets', issue: 1 } },
    { path: '/api/planning', body: { button: 'grill', repo: 'acme/widgets', map: 5, issue: 14 } },
  ]);
});

test('a Planning card and detail page Grill by default, and offer Triage, Diagnose and Send to wayfinder', async () => {
  posted.length = 0;
  const page = await renderProject();
  await waitForText('#2 Which colour?');

  await chooseAction(page, page.container, 1, 'Grill');
  await waitForText('/grill-with-docs 1');
  await chooseAction(page, page.container, 1, 'Diagnose');
  await waitForText('/diagnose-to-ticket 1');
  await chooseAction(page, page.container, 1, 'Send to wayfinder');
  await waitForText('/wayfinder 1');
  assert.deepEqual(posted, [
    { path: '/api/planning', body: { button: 'grill-issue', repo: 'acme/widgets', issue: 1 } },
    { path: '/api/planning', body: { button: 'diagnose', repo: 'acme/widgets', issue: 1 } },
    { path: '/api/planning', body: { button: 'wayfinder', repo: 'acme/widgets', issue: 1 } },
  ]);
  await page.unmount();

  posted.length = 0;
  const detail = await renderTicket('/projects/acme/widgets/tickets/1', 1, 'Odd crash');
  await chooseAction(detail, detail.container, 1, 'Diagnose');
  await waitForText('/diagnose-to-ticket 1');
  assert.deepEqual(posted, [{ path: '/api/planning', body: { button: 'diagnose', repo: 'acme/widgets', issue: 1 } }]);
  await detail.unmount();
});

for (const [kind, shown] of [
  ['triage', 'triaging'],
  ['diagnose', 'diagnosing'],
] as const) {
  test(`while a ${kind} session is open the Planning button is disabled and the card says ${shown}`, async () => {
    await withCard(2, { session: kind }, async () => {
      const page = await renderProject();
      const two = found(page.container, '[data-issue="2"]');
      assert.equal((await button(page, page.container, 2, 'Grill')).disabled, true);
      assert.equal(labelled(two as HTMLElement, 'More actions for #2').disabled, true);
      assert.deepEqual(chips(two), [shown, 'needs info']);
      assert.ok(two.textContent?.includes(`a ${kind} session is open`), two.textContent ?? '');
      await page.unmount();
    });
  });
}

const NEW_IDEA = '/projects/acme/widgets/tickets/new';

function media(name: string, type: string, text = name, size?: number): File {
  const file = new File([text], name, { type });
  // A file over GitHub's limits, without holding that many bytes.
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size });
  return file;
}

async function attach(page: Page, files: File[]): Promise<void> {
  const input = control<HTMLInputElement>(page.container, 'Attachments');
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  await page.act(() => input.dispatchEvent(new Event('change', { bubbles: true })));
}

/** Pastes onto the description, and says whether the page took the paste over. */
async function paste(page: Page, files: File[], text = ''): Promise<boolean> {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files, getData: () => text } });
  await page.act(() => control(page.container, 'Description').dispatchEvent(event));
  return event.defaultPrevented;
}

function thumbnails(page: Page): string[] {
  return [...page.container.querySelectorAll('[aria-label="Attached files"] img, [aria-label="Attached files"] video')].map(
    (shown) => `${shown.tagName.toLowerCase()} ${shown.getAttribute('title') ?? ''}`,
  );
}

async function writeIdea(page: Page, title: string, description = ''): Promise<void> {
  await page.act(() => choose(control(page.container, 'Title'), title));
  await page.act(() => choose(control(page.container, 'Description'), description));
}

const createButton = (page: Page) => labelled(page.container, 'Create issue');

test('New idea opens a page of its own, which won\'t send without a title', async () => {
  posted.length = 0;
  const page = await renderAt('/projects/acme/widgets', '#1 Odd crash');

  await page.act(() => labelled(page.container, 'New idea').click());
  await until(() => page.container.querySelector('[aria-label="Title"]') !== null, 'the New idea page rendered');

  assert.equal(page.router.state.location.pathname, NEW_IDEA);
  assert.equal(control<HTMLInputElement>(page.container, 'Attachments').getAttribute('accept'), 'image/*,video/*');
  assert.equal(createButton(page).disabled, true);
  await page.act(() => choose(control(page.container, 'Title'), '   '));
  assert.equal(createButton(page).disabled, true);
  assert.deepEqual(posted, [], 'nothing is launched');
  await page.unmount();
});

test('a New idea is sent with its picked and pasted files, and the board reports the new issue', async () => {
  posted.length = 0;
  ideaReply = { status: 200, body: { number: 77, url: 'https://github.com/acme/widgets/issues/77', failed: [] } };
  const page = await renderAt(NEW_IDEA, 'New idea');

  await writeIdea(page, 'Lids', 'Widgets need lids.');
  await attach(page, [media('a.png', 'image/png', 'first'), media('clip.mov', 'video/quicktime', 'second')]);
  assert.equal(await paste(page, [media('image.png', 'image/png', 'third')]), true);
  // Copied text that carries a picture of itself, as spreadsheet cells do, is pasted as text.
  assert.equal(await paste(page, [media('cells.png', 'image/png')], 'a\tb'), false);
  assert.deepEqual(thumbnails(page), ['img a.png', 'video clip.mov', 'img image.png']);
  await page.act(() => labelled(page.container, 'Remove a.png').click());
  assert.deepEqual(thumbnails(page), ['video clip.mov', 'img image.png']);

  fetched.length = 0;
  await page.act(() => createButton(page).click());
  await waitForText('Created #77');
  await until(() => fetched.includes('/api/board?repo=acme%2Fwidgets'), 'the board was read again');

  assert.equal(page.router.state.location.pathname, '/projects/acme/widgets');
  assert.ok(page.container.querySelector('a[href="/projects/acme/widgets/tickets/77"]'), 'the notice links to the Ticket');
  assert.deepEqual(posted, [
    {
      path: '/api/idea',
      body: {
        repo: 'acme/widgets',
        title: 'Lids',
        description: 'Widgets need lids.',
        attachments: [
          { name: 'clip.mov', data: Buffer.from('second').toString('base64') },
          { name: 'image.png', data: Buffer.from('third').toString('base64') },
        ],
      },
    },
  ]);
  await page.unmount();
});

test("the New idea page files the issue in the Project its dropdown names, and returns to that Project's board", async () => {
  posted.length = 0;
  ideaReply = { status: 200, body: { number: 12, url: 'https://github.com/acme/gadgets/issues/12', failed: [] } };
  const page = await renderAt(NEW_IDEA, 'New idea');
  const select = () => control<HTMLSelectElement>(page.container, 'File in Project');
  await until(() => select().options.length === 2, 'the Projects are listed');
  assert.deepEqual([...select().options].map((option) => [option.value, option.textContent]), [
    ['acme/widgets', 'widgets'],
    ['acme/gadgets', 'gadgets'],
  ]);
  assert.equal(select().value, 'acme/widgets', "it starts on the URL's Project");

  await writeIdea(page, 'Lids');
  await page.act(() => choose(select(), 'acme/gadgets'));
  await page.act(() => createButton(page).click());
  await waitForText('Created #12');

  assert.equal(page.router.state.location.pathname, '/projects/acme/gadgets');
  assert.ok(page.container.querySelector('a[href="/projects/acme/gadgets/tickets/12"]'), 'the notice links to the Ticket there');
  assert.deepEqual(posted, [{ path: '/api/idea', body: { repo: 'acme/gadgets', title: 'Lids', description: '', attachments: [] } }]);
  await page.unmount();
});

test('an issue created without some of its attachments is reported as created', async () => {
  ideaReply = { status: 200, body: { number: 78, url: 'https://github.com/acme/widgets/issues/78', failed: ['clip.mov'] } };
  const page = await renderAt(NEW_IDEA, 'New idea');

  await writeIdea(page, 'Lids');
  await page.act(() => createButton(page).click());
  await waitForText('Created #78, 1 attachment failed: clip.mov');

  assert.equal(page.router.state.location.pathname, '/projects/acme/widgets');
  // The board has red text of its own, so only the text is compared: none of it is about this issue.
  const errors = [...page.container.querySelectorAll('.danger')].map((shown) => shown.textContent ?? '');
  assert.deepEqual(errors.filter((text) => /#78|attachment|clip\.mov/.test(text)), [], 'the failure is not shown as an error');
  await page.unmount();
});

test('a New idea that fails keeps the page, its text and its attachments', async () => {
  ideaReply = { status: 502, body: { error: 'gh could not create the issue: no network' } };
  const page = await renderAt(NEW_IDEA, 'New idea');

  await writeIdea(page, 'Lids', 'Widgets need lids.');
  await attach(page, [media('a.png', 'image/png')]);
  await page.act(() => createButton(page).click());
  await waitForText('gh could not create the issue: no network');

  assert.equal(page.router.state.location.pathname, NEW_IDEA);
  assert.equal(control<HTMLInputElement>(page.container, 'Title').value, 'Lids');
  assert.equal(control<HTMLTextAreaElement>(page.container, 'Description').value, 'Widgets need lids.');
  assert.deepEqual(thumbnails(page), ['img a.png']);
  assert.equal(createButton(page).disabled, false, 'it can be sent again');
  await page.unmount();
});

test('the New idea page refuses files it could not send', async () => {
  const MB = 1024 * 1024;
  const page = await renderAt(NEW_IDEA, 'New idea');

  await attach(page, [
    media('big.png', 'image/png', 'x', 10 * MB + 1),
    media('big.mp4', 'video/mp4', 'x', 100 * MB + 1),
    media('notes.pdf', 'application/pdf'),
    media('fits.png', 'image/png', 'x', 10 * MB),
    media('long.mp4', 'video/mp4', 'x', 100 * MB),
    media('more.mp4', 'video/mp4', 'x', 20 * MB),
  ]);

  assert.deepEqual(thumbnails(page), ['img fits.png', 'video long.mp4']);
  const text = page.container.textContent ?? '';
  for (const refusal of [
    'big.png is over 10 MB',
    'big.mp4 is over 100 MB',
    'notes.pdf is not an image or video',
    'more.mp4 does not fit: send fewer or smaller attachments',
  ]) {
    assert.ok(text.includes(refusal), `the page says "${refusal}"; page text: ${text}`);
  }
  await page.unmount();
});

function found(container: Element, selector: string): Element {
  const element = container.querySelector(selector);
  assert.ok(element, `the page has ${selector}`);
  return element;
}

function chips(container: Element): string[] {
  return [...container.querySelectorAll('[data-slot="badge"]')].map((chip) => chip.textContent ?? '');
}

function issues(container: Element): number[] {
  return [...container.querySelectorAll('[data-issue]')].map((card) => Number(card.getAttribute('data-issue')));
}

/** The groups the board shows, in order, each with its cards and rows: `#n` for a card, `wn` for a Wayfinder row. */
function groups(container: Element): Array<[string, string[]]> {
  return [...container.querySelectorAll('[data-group]')].map((group) => [
    group.getAttribute('data-group') ?? '',
    [...group.querySelectorAll('[data-issue], [data-child]')].map((entry) =>
      entry.hasAttribute('data-issue') ? `#${entry.getAttribute('data-issue')}` : `w${entry.getAttribute('data-child')}`,
    ),
  ]);
}

function pickStage(page: { container: HTMLElement; act: (fn: () => void) => Promise<void> }, label: string): Promise<void> {
  const rail = found(page.container, '[aria-label="Ticket stages"]');
  return page.act(() => [...rail.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.startsWith(label))!.click());
}

test('the board groups each map and spec, newest first, then Other Tickets, with each Ticket once and a stage meter on every card', async () => {
  const page = await renderProject();

  const rail = found(page.container, '[aria-label="Ticket stages"]');
  const railButtons = [...rail.querySelectorAll('button')].map((button) => button.textContent ?? '');
  assert.deepEqual(railButtons, ['All12', 'Planning2', 'Ready3', 'Implementing2', 'In review4', 'PR open1', 'Merged1'], 'Wayfinder work is never counted');
  assert.equal(rail.querySelector('[aria-pressed="true"]')?.textContent?.startsWith('All'), true);
  assert.match(found(page.container, '[aria-label="Tickets"] h2').textContent ?? '', /^All Tickets\s*12$/, 'the heading counts as the rail does');

  assert.deepEqual(groups(page.container), [
    ['31', []],
    ['30', ['#4', '#8']],
    ['5', ['#6', 'w14', 'w15', 'w9']],
    ['other', ['#1', '#2', '#16', '#40', '#41', '#50', '#51', '#52', '#53', '#60']],
  ]);
  const cards = issues(page.container);
  assert.equal(new Set(cards).size, cards.length, 'no Ticket is listed twice');
  assert.equal(cards.includes(61), false, 'All leaves out Merged');
  assert.equal(page.container.querySelectorAll('[data-stage-meter]').length, cards.length);
  assert.deepEqual(chips(found(page.container, '[data-issue="1"]')), []);
  assert.deepEqual(chips(found(page.container, '[data-issue="2"]')), ['triaging', 'needs info']);

  await pickStage(page, 'Ready');
  assert.deepEqual(groups(page.container), [
    ['30', ['#4', '#8']],
    ['5', ['#6']],
  ]);
  assert.match(found(page.container, '[aria-label="Tickets"] h2').textContent ?? '', /^Ready\s*3$/);

  await pickStage(page, 'Planning');
  assert.deepEqual(groups(page.container), [['other', ['#1', '#2']]], 'a stage hides Wayfinder work and the groups with nothing in it');

  await pickStage(page, 'Merged');
  assert.deepEqual(groups(page.container), [['31', ['#61']]]);

  await pickStage(page, 'Merged');
  assert.equal(groups(page.container).length, 4);
  await page.unmount();
});

test("a map's or spec's children follow its sub-issue order, Frontier first, each part keeping that order", async () => {
  const path = '/api/board?repo=acme%2Fwidgets';
  const stubbed = STUB_API[path];
  const base = board(null);
  STUB_API[path] = {
    ...base,
    // #8 unblocked, so both of the spec's Tickets are on its Frontier.
    tickets: base.tickets.map((item) => (item.issue === 8 ? { ...item, blockers: { allClosed: true, open: [] } } : item)),
    containers: base.containers.map((item) => (item.number === 30 ? { ...item, subIssues: [8, 4] } : item)),
  };
  try {
    const page = await renderProject();
    const shown = new Map(groups(page.container));
    assert.deepEqual(shown.get('30'), ['#8', '#4'], 'the spec follows its sub-issue order, not issue numbers');
    assert.deepEqual(shown.get('5'), ['#6', 'w14', 'w15', 'w9'], 'the Frontier (#6, #14) first, then the rest, each in sub-issue order');
    await page.unmount();
  } finally {
    STUB_API[path] = stubbed;
  }
});

test('a group header links to its issue on GitHub with its kind, its session and how many children are closed', async () => {
  const page = await renderProject();
  const header = found(page.container, '[data-group="5"] h3');
  const link = found(header, 'a[href="https://github.com/acme/widgets/issues/5"]');
  assert.equal(link.textContent, '#5 Widget roadmap');
  assert.deepEqual(chips(header), ['map', 'grilling']);
  assert.match(header.textContent ?? '', /3 closed/);
  assert.equal(header.querySelector('button'), null, 'a group has no map-level action');
  assert.match(found(page.container, '[data-group="31"] h3').textContent ?? '', /#31 Shipped spec.*spec.*4 closed/);
  await page.unmount();
});

test('the Frontier leads each group, and a child with an open blocker is dimmed, says what blocks it and cannot start', async () => {
  const page = await renderProject();
  const map = found(page.container, '[data-group="5"]');
  assert.ok(found(map, '[data-child="14"]').hasAttribute('data-frontier'));
  assert.ok(found(map, '[data-issue="6"]').hasAttribute('data-frontier'));
  assert.equal(found(map, '[data-child="9"]').hasAttribute('data-frontier'), false, 'an open session keeps it off the Frontier');
  assert.equal(page.container.querySelector('[data-group="other"] [data-frontier]'), null, 'Other Tickets have no Frontier: they keep the board order');

  const blockedRow = found(map, '[data-child="15"]') as HTMLElement;
  assert.match(blockedRow.className, /opacity-60/);
  assert.match(blockedRow.textContent ?? '', /blocked by #9/);
  assert.equal(labelled(blockedRow, 'Grill #15').disabled, true);
  assert.equal(labelled(found(map, '[data-child="9"]') as HTMLElement, 'Grill #9').disabled, true, 'an open grill disables Grill');
  assert.equal(labelled(found(map, '[data-child="14"]') as HTMLElement, 'Grill #14').disabled, false);
  assert.deepEqual(chips(found(map, '[data-child="9"]')), ['grilling']);

  assert.ok(found(page.container, '[data-issue="4"]').hasAttribute('data-frontier'));
  const blockedCard = found(page.container, '[data-issue="8"]') as HTMLElement;
  assert.equal(blockedCard.hasAttribute('data-frontier'), false);
  assert.match(blockedCard.className, /opacity-60/);
  assert.match(blockedCard.textContent ?? '', /blocked by #3/);
  assert.equal(labelled(blockedCard, 'Implement #8').disabled, true, 'a blocked Ready Ticket cannot be Implemented');
  assert.equal(labelled(blockedCard, 'Implement #8').title, 'blocked by #3');
  assert.equal(labelled(found(page.container, '[data-issue="6"]') as HTMLElement, 'Implement #6').disabled, false);
  await page.unmount();
});

test('the Maps and specs page is gone: no route serves it and the nav does not link it', async () => {
  const page = await renderProject();
  const nav = found(page.container, 'nav[aria-label="Primary"]');
  assert.equal(nav.querySelector('a[href="/projects/acme/widgets/maps"]'), null);
  assert.equal(nav.textContent?.includes('Maps'), false);
  await page.unmount();

  const { createMemoryHistory } = await import('@tanstack/react-router');
  const { createAppRouter } = await import('../src/app.tsx');
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/'] }));
  assert.equal(Object.keys(router.routesByPath).some((path) => path.endsWith('/maps')), false);
});

test('the Ready cards show each Ticket\'s score, Starting Tier, blockers and way here', async () => {
  const page = await renderProject();

  const four = found(page.container, '[data-issue="4"]');
  for (const expected of ['#4 Add the knob', 'S · verifiable', 'Starting Tier flash-high', 'no open blockers']) {
    assert.ok(four.textContent?.includes(expected), `#4 shows "${expected}": ${four.textContent ?? ''}`);
  }
  const eight = found(page.container, '[data-issue="8"]');
  for (const expected of ['#8 Paint the knob', 'blocked by #3']) {
    assert.ok(eight.textContent?.includes(expected), `#8 shows "${expected}": ${eight.textContent ?? ''}`);
  }
  const six = found(page.container, '[data-issue="6"]');
  for (const expected of ['unscored', 'Starting Tier sonnet-high', 'no open blockers']) {
    assert.ok(six.textContent?.includes(expected), `#6 shows "${expected}": ${six.textContent ?? ''}`);
  }
  assert.deepEqual(chips(six), ['haiku-high failed', 'last: escalated', 'retro candidate']);
  await page.unmount();
});

test('only Refresh sweeps: mounting and focusing the board read it, and the Updated stamp follows the answer', async () => {
  posted.length = 0;
  fetched.length = 0;
  const page = await renderProject();
  const reads = () => fetched.filter((path) => path.startsWith('/api/board?')).length;
  assert.equal(reads(), 1);
  await waitForText('Not collected yet');

  await page.act(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    window.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    window.dispatchEvent(new Event('visibilitychange'));
  });
  await until(() => reads() === 2, 'focus reads the board again');
  assert.deepEqual(posted, []);

  await page.act(() => labelled(page.container, 'Refresh').click());
  await waitForText('Updated 5m ago');
  const refreshed = labelled(page.container, 'Refresh');
  assert.equal(refreshed.textContent, '', 'the Refresh control is its icon, not a word');
  assert.ok(refreshed.querySelector('svg'), 'the Refresh control has an icon');
  assert.deepEqual(posted, [{ path: '/api/board/refresh', body: { repo: 'acme/widgets' } }]);
  await page.unmount();
});

test('a board action reads the board again', async () => {
  const page = await renderProject();
  await waitForText('acme/widgets#7');
  const reads = () => fetched.filter((path) => path.startsWith('/api/board?')).length;

  for (const act of [
    () => chooseAction(page, page.container, 1, 'Triage'),
    () => chooseAttemptAction(page, page.container, 'att_1', 'Done'),
  ]) {
    const before = reads();
    await act();
    await until(() => reads() > before, 'the action reads the board again');
  }
  await page.unmount();
});

function resize(width: number): void {
  (window as unknown as { happyDOM: { setViewport(size: { width: number }): void } }).happyDOM.setViewport({ width });
}

test('In flight stays above the board, and folds away on a narrow screen', async (t) => {
  t.after(() => resize(1280));
  resize(390);
  const page = await renderProject();
  await waitForText('acme/widgets#7');

  const details = found(page.container, 'details') as HTMLDetailsElement;
  assert.equal(details.open, false);
  assert.match(details.querySelector('summary')?.textContent ?? '', /In flight 2/);
  assert.ok(details.querySelector('[data-attempt="att_1"]'), 'the in-flight Attempts are inside it');
  assert.ok(details.compareDocumentPosition(found(page.container, '[aria-label="Tickets"]')) & Node.DOCUMENT_POSITION_FOLLOWING);

  await page.act(() => resize(1280));
  await until(() => details.open, 'a wide screen shows the Attempts');
  await page.unmount();
});

test('Recent is its own page, linked from the nav beside Board and Report', async () => {
  const page = await renderProject();
  await waitForText('#4 Add the knob');
  assert.equal(page.container.querySelector('[data-attempt="att_2"]'), null, 'Recent is not on the board');

  const nav = found(page.container, 'nav[aria-label="Primary"]');
  assert.deepEqual([...nav.querySelectorAll('a')].map((link) => link.textContent), ['Board', 'Recent', 'PRs 2', 'Report']);
  const recent = [...nav.querySelectorAll<HTMLAnchorElement>('a')].find((link) => link.textContent === 'Recent');
  assert.ok(recent, 'the nav has Recent');
  await page.act(() => recent.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 })));

  await waitForText('acme/widgets#8');
  assert.ok(page.container.querySelector('[data-attempt="att_closed"]'), 'Recent lists ended Attempts');
  assert.equal(page.container.querySelector('[aria-label="Tickets"]'), null, 'the board is not on Recent');
  assert.equal(page.container.querySelector('nav[aria-label="Primary"] a[data-status="active"]')?.textContent, 'Recent');

  // The nav remembers the Project the board was showing, so Board leads straight back to it.
  assert.equal(page.container.querySelector<HTMLSelectElement>('select[aria-label="Project"]')?.value, 'acme/widgets');
  const board = [...nav.querySelectorAll<HTMLAnchorElement>('a')].find((link) => link.textContent === 'Board');
  assert.equal(board?.getAttribute('href'), '/projects/acme/widgets');
  await page.act(() => board!.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 })));
  await waitForText('#4 Add the knob');
  assert.ok(page.container.querySelector('[aria-label="Tickets"]'), 'Board went back to the Project');
  await page.unmount();
});

test('a Needs you Mark link opens its form on Recent, and the Review opens in place', async (t) => {
  t.after(() => resize(1280));
  resize(390);
  const page = await renderAt('/report', 'acme/widgets#12');
  const item = (attempt: string) => page.container.querySelector(`.needs-you [data-needs="${attempt}"]`)!;
  const markLink = () => item('att_skip').querySelector<HTMLAnchorElement>('a[href^="/recent"]')!;
  const backToReport = async () => {
    const report = [...page.container.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Primary"] a')].find((link) => link.textContent === 'Report');
    assert.ok(report, 'the nav has Report');
    await page.act(() => report.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 })));
    await waitForText('acme/widgets#12');
  };

  await page.act(() => markLink().click());
  await waitForText('End reason?');
  assert.ok(page.container.querySelector('[data-attempt="att_skip"] [aria-label="End reason"]'), 'the mark link opens that Attempt\'s mark form');
  const cancel = [...page.container.querySelectorAll<HTMLButtonElement>('[data-attempt="att_skip"] button')].find((button) => button.textContent === 'Cancel')!;
  await page.act(() => cancel.click());
  assert.equal(page.container.querySelector('[data-attempt="att_skip"] [aria-label="End reason"]'), null);

  await backToReport();
  await page.act(() => markLink().click());
  await waitForText('End reason?');
  assert.ok(page.container.querySelector('[data-attempt="att_skip"] [aria-label="End reason"]'), 'the same link opens the form again');

  await backToReport();
  const review = [...item('att_2').querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Review');
  assert.ok(review, 'the done Attempt offers Review');
  await page.act(() => review.click());
  await waitForText('Router picks opus-medium');
  assert.ok(item('att_2').querySelector('form'), 'the Review form opens on the Report itself');
  await page.unmount();
});

test('an in-flight Attempt ends as done at once, or abandoned with an optional Blame', async () => {
  posted.length = 0;
  const page = await renderProject();
  await waitForText('acme/widgets#7');

  await chooseAttemptAction(page, page.container, 'att_1', 'Done');
  assert.equal(page.container.querySelector('[aria-label="End as done"]'), null, 'Done opens no form');
  await until(() => posted.length === 1, 'Done is sent at once');

  await chooseAttemptAction(page, page.container, 'att_1', 'Abandon');
  const abandon = found(page.container, '[data-attempt="att_1"] form');
  assert.deepEqual(
    [...abandon.querySelectorAll('select, input')].map((element) => element.getAttribute('aria-label')),
    ['Blame'],
    'Abandon asks only for Blame',
  );

  await page.act(() => choose(control(page.container, 'Blame'), 'spec'));
  await page.act(() => control<HTMLButtonElement>(page.container, 'End as abandoned').click());

  const deadline = Date.now() + 5_000;
  while (posted.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(posted, [
    { path: '/api/end', body: { attempt: 'att_1', reason: 'done' } },
    { path: '/api/end', body: { attempt: 'att_1', reason: 'abandoned', blame: 'spec' } },
  ]);
  await page.unmount();
});

test('escalate offers the next rung or a higher Tier with a note, and shows the refusal at the top Tier', async () => {
  posted.length = 0;
  const page = await renderProject();
  await waitForText('acme/widgets#10');

  await chooseAttemptAction(page, page.container, 'att_1', 'Escalate');
  assert.equal(control<HTMLSelectElement>(page.container, 'Escalate to').value, 'sonnet-high');
  await page.act(() => choose(control(page.container, 'Escalate to'), 'opus-medium'));
  await page.act(() => choose(control(page.container, 'Note for the next Attempt'), 'edge case'));
  await page.act(() => control<HTMLButtonElement>(page.container, 'Escalate now').click());
  await waitForText('Escalated to opus-medium. Opening in Orca');
  assert.deepEqual(posted, [{ path: '/api/escalate', body: { attempt: 'att_1', to: 'opus-medium', note: 'edge case' } }]);

  await chooseAttemptAction(page, page.container, 'att_top', 'Escalate');
  await waitForText('opus-high is the top Tier');
  assert.equal(page.container.querySelector('[data-attempt="att_top"] [aria-label="Escalate now"]'), null);
  await page.unmount();
});

test('an Attempt ended by closing the tab is highlighted with the mark form open, and the form sends only what changed', async () => {
  posted.length = 0;
  const page = await renderAt('/recent', 'acme/widgets#11');

  const closed = page.container.querySelector('[data-attempt="att_closed"]');
  assert.ok(closed?.classList.contains('needs-mark'), 'the closed-tab Attempt is highlighted');
  assert.ok(closed?.querySelector('[aria-label="End reason"]'), 'its mark form is ready');
  assert.equal(page.container.querySelector('[data-attempt="att_2"] [aria-label="End reason"]'), null);

  await page.act(() => choose(closed!.querySelector<HTMLSelectElement>('[aria-label="End reason"]')!, 'done'));
  await page.act(() => choose(closed!.querySelector<HTMLInputElement>('[aria-label="Note"]')!, 'closed by accident'));
  await page.act(() => closed!.querySelector<HTMLButtonElement>('[aria-label="Save mark"]')!.click());

  await chooseAttemptAction(page, page.container, 'att_2', 'Mark');
  const done = page.container.querySelector('[data-attempt="att_2"]')!;
  assert.equal(done.querySelector<HTMLSelectElement>('[aria-label="End reason"]')?.value, 'done', 'the form starts from the recorded end');
  await page.act(() => choose(done.querySelector<HTMLSelectElement>('[aria-label="Blame"]')!, 'route'));
  await page.act(() => done.querySelector<HTMLButtonElement>('[aria-label="Save mark"]')!.click());

  const deadline = Date.now() + 5_000;
  while (posted.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(posted, [
    { path: '/api/mark', body: { attempt: 'att_closed', endReason: 'done', note: 'closed by accident' } },
    { path: '/api/mark', body: { attempt: 'att_2', blame: 'route' } },
  ]);
  await page.unmount();
});

test('an Attempt ended by an annotation alone is shown as ended, with no in-flight buttons and its recorded end in the mark form', async () => {
  const page = await renderAt('/recent', 'acme/widgets#13');

  const row = page.container.querySelector('[data-attempt="att_marked"]');
  assert.ok(row, 'the annotation-ended Attempt is in Recent');
  const scope = await attemptMenu(page, page.container, 'att_marked');
  assert.deepEqual(menuItems(scope), ['Review', 'Mark']);
  for (const label of ['Done', 'Escalate', 'Abandon']) {
    assert.ok(!menuItems(scope).includes(label), `the ended Attempt does not offer ${label}`);
  }

  await page.act(() => menuItem(scope, 'Mark').click());
  const mark = page.container.querySelector('[data-attempt="att_marked"]')!;
  assert.equal(mark.querySelector<HTMLSelectElement>('[aria-label="End reason"]')?.value, 'abandoned', 'the mark form starts from the recorded end');
  await page.unmount();
});

test('an Implementing card shows its Attempt on a Tier and Route with how long it has run', async () => {
  const page = await renderProject();

  assert.deepEqual(issues(page.container).filter((issue) => [40, 41].includes(issue)), [40, 41]);
  const forty = found(page.container, '[data-issue="40"]');
  assert.equal(forty.getAttribute('data-ticket-stage'), 'implementing');
  assert.equal(forty.querySelector('[data-stage-meter="implementing"]') !== null, true);
  for (const expected of ['#40 Still being built', 'haiku-high', 'claude-code:claude-haiku-5-5:high', 'in flight 2h 5m']) {
    assert.ok(forty.textContent?.includes(expected), `#40 shows "${expected}": ${forty.textContent ?? ''}`);
  }
  const top = found(page.container, '[data-issue="41"]');
  for (const expected of ['Off-Ladder', 'claude-code:claude-opus-5-5:max', 'in flight under 1m']) {
    assert.ok(top.textContent?.includes(expected), `#41 shows "${expected}": ${top.textContent ?? ''}`);
  }
  await page.unmount();
});

test('an Implementing card ends, escalates and marks its Attempt, and says why it cannot escalate', async () => {
  posted.length = 0;
  const page = await renderProject();

  assert.equal((await button(page, page.container, 41, 'Escalate')).disabled, true);
  assert.ok(found(page.container, '[data-issue="41"]').textContent?.includes('ran an Off-Ladder Route'), 'the refusal is on the card');
  assert.equal((await button(page, page.container, 40, 'Escalate')).disabled, false);

  // The list above the board has forms of its own, so each control is looked for on the card.
  const forty = found(page.container, '[data-issue="40"]');
  await chooseAction(page, page.container, 40, 'Done');
  assert.equal(forty.querySelector('[aria-label="End as done"]'), null, 'Done opens no form');
  await until(() => posted.length === 1, 'Done is sent at once');
  await chooseAction(page, page.container, 40, 'Abandon');
  await page.act(() => control<HTMLButtonElement>(forty, 'End as abandoned').click());
  await chooseAction(page, page.container, 40, 'Escalate');
  await page.act(() => control<HTMLButtonElement>(forty, 'Escalate now').click());
  await waitForText('Escalated to sonnet-high. Opening in Orca');
  await chooseAction(page, page.container, 40, 'Mark');
  await page.act(() => choose(control(forty, 'Blame'), 'environment'));
  await page.act(() => control<HTMLButtonElement>(forty, 'Save mark').click());

  await until(() => posted.length === 4, 'all four actions are sent');
  assert.deepEqual(posted, [
    { path: '/api/end', body: { attempt: 'att_40', reason: 'done' } },
    { path: '/api/end', body: { attempt: 'att_40', reason: 'abandoned', blame: null } },
    { path: '/api/escalate', body: { attempt: 'att_40', to: null, note: null } },
    { path: '/api/mark', body: { attempt: 'att_40', blame: 'environment' } },
  ]);
  await page.unmount();
});

test('an In review card offers Review for a done Attempt, and shows a Review in flight on its Tier', async () => {
  posted.length = 0;
  const page = await renderProject();

  assert.deepEqual(
    issues(page.container).filter((issue) => [50, 51, 52, 53].includes(issue)),
    [50, 51, 52, 53],
  );
  const running = found(page.container, '[data-issue="51"]');
  assert.equal(running.getAttribute('data-ticket-stage'), 'in-review');
  assert.ok(running.textContent?.includes('Review in flight on opus-medium for 3d 4h'), running.textContent ?? '');

  assert.deepEqual(chips(found(page.container, '[data-issue="50"]')), ['haiku-high clean']);
  assert.equal((await button(page, page.container, 50, 'Review')).disabled, false);
  await chooseAction(page, page.container, 50, 'Review');
  await waitForText('Router picks opus-medium');
  await page.act(() => control<HTMLButtonElement>(found(page.container, '[data-issue="50"]'), 'Launch Review').click());
  await waitForText('Review of att_50 on opus-medium. Opening in Orca');
  assert.deepEqual(posted, [{ path: '/api/review', body: { attempt: 'att_50', tier: null } }]);
  await page.unmount();
});

test('an unmarked Attempt asks to be marked first, and an unavailable Review says why on the card', async () => {
  posted.length = 0;
  const page = await renderProject();

  const unmarked = found(page.container, '[data-issue="52"]');
  assert.deepEqual(chips(unmarked), ['haiku-high', 'unmarked']);
  assert.ok(unmarked.textContent?.includes('the Attempt ended with no end reason; mark it done first'));

  const unknown = found(page.container, '[data-issue="53"]');
  assert.deepEqual(chips(unknown), ['haiku-high', 'PR unknown']);
  assert.ok(unknown.textContent?.includes('the Attempt already has a Review'));
  const refused = await button(page, page.container, 53, 'Review');
  assert.equal(refused.disabled, true);
  assert.equal(refused.title, 'the Attempt already has a Review');

  await chooseAction(page, page.container, 52, 'Mark');
  await page.act(() => choose(control(unmarked, 'End reason'), 'done'));
  await page.act(() => control<HTMLButtonElement>(unmarked, 'Save mark').click());
  await until(() => posted.length === 1, 'the mark is sent');
  assert.deepEqual(posted, [{ path: '/api/mark', body: { attempt: 'att_52', endReason: 'done' } }]);
  await page.unmount();
});

test('a PR open card links to the PR, and a Merged card links to it with its merge time', async () => {
  const page = await renderProject();

  const sixty = found(page.container, '[data-issue="60"]');
  assert.equal(sixty.getAttribute('data-ticket-stage'), 'pr-open');
  assert.ok(sixty.textContent?.includes('#60 Ready to merge'), sixty.textContent ?? '');
  const links = [...sixty.querySelectorAll('a[href="https://github.com/acme/widgets/pull/64"]')].map((link) => link.textContent);
  assert.deepEqual(links, ['Open PR', 'PR #64']);

  await pickStage(page, 'Merged');
  const sixtyOne = found(page.container, '[data-issue="61"]');
  assert.equal(sixtyOne.getAttribute('data-ticket-stage'), 'merged');
  assert.ok(sixtyOne.textContent?.includes('#61 Merged yesterday'), sixtyOne.textContent ?? '');
  found(sixtyOne, 'a[href="https://github.com/acme/widgets/pull/65"]');
  assert.ok(
    sixtyOne.textContent?.includes(`merged ${new Date('2026-11-23T08:00:00.000Z').toLocaleString()}`),
    sixtyOne.textContent ?? '',
  );
  await page.unmount();
});

test('every card carries its Needs-you chips, and the board counts them', async () => {
  const page = await renderProject();

  // #6 in Ready and #52 in In review carry theirs too; their own tests check them.
  assert.deepEqual(chips(found(page.container, '[data-issue="60"]')), ['haiku-high clean', 'grader disagreement']);
  assert.match(found(page.container, '[aria-label="Tickets"] header').textContent ?? '', /3 needs you/, 'counted over the cards shown');
  // A kept worktree is shown beside them, but is not a Needs-you flag and is not counted.
  await pickStage(page, 'Merged');
  assert.deepEqual(chips(found(page.container, '[data-issue="61"]')), ['haiku-high clean', 'unmarked', 'Worktree kept: uncommitted changes']);
  assert.match(found(page.container, '[aria-label="Tickets"] header').textContent ?? '', /1 needs you/);
  await page.unmount();
});

async function renderAt(path: string, ready: string) {
  const { QueryClient } = await import('@tanstack/react-query');
  const { createMemoryHistory } = await import('@tanstack/react-router');
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { App, createAppRouter } = await import('../src/app.tsx');

  const container = document.createElement('div');
  document.body.append(container);
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  const root = createRoot(container);
  await act(async () => {
    root.render(<App router={router} queryClient={new QueryClient({ defaultOptions: { queries: { retry: false } } })} />);
  });
  await waitForText(ready);
  return {
    container,
    router,
    async act(action: () => void) {
      await act(async () => action());
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function rowTexts(container: HTMLElement, selector: string): string[] {
  return [...container.querySelectorAll(selector)].map((row) =>
    [...row.querySelectorAll('td')].map((cell) => cell.textContent ?? '').join(' ').replace(/\s+/g, ' ').trim(),
  );
}

/** A Ticket detail page, once its own route has rendered rather than the board card with the same title. */
async function renderTicket(path: string, issue: number, title: string) {
  const page = await renderAt(path, title);
  await until(() => page.container.querySelector(`[data-ticket="${issue}"]`) !== null, `Ticket ${issue} rendered`);
  return page;
}

test('the Report view shows Needs you, the Tier table with Off-Ladder below a divider, the Grader and Planning lines', async () => {
  const page = await renderAt('/report', 'Ladder v3');
  const text = page.container.textContent ?? '';
  for (const expected of [
    'last 7 days',
    'Needs you',
    'acme/widgets#12',
    'Grade v1 failed: escalated',
    '2 Attempts ungraded',
    'Grader: agreed on 3 of 4 (75%)',
    'Planning: 2 sessions (1 grill, 1 triage)',
    'Retros: 1 session · 3,000 tokens · ~7d quota 0.5% · ~$0.75 notional',
    'Walkthroughs: 2 sessions · 4,000 tokens · ~7d quota 1.0% · ~$1.50 notional',
  ]) {
    assert.ok(text.includes(expected), `the Report shows "${expected}"; page text: ${text}`);
  }

  const tierRows = rowTexts(page.container, 'table.tiers tbody tr');
  assert.deepEqual(tierRows.map((row) => row.split(' ')[0]), ['flash-high', 'sonnet-high', 'opus-high', 'Off-Ladder', 'claude-code']);
  assert.ok(page.container.querySelector('table.tiers tbody.off-ladder'), 'Off-Ladder rows sit in their own section below a divider');
  await page.unmount();
});

test('each Ticket shows its score, its Tiers with each Grade, its total and cost parts, and the winner; a Tier filters the list', async () => {
  const page = await renderAt('/report', 'acme/widgets#13');
  const tickets = () => rowTexts(page.container, 'table.tickets tbody tr');
  const [seven, thirteen, fourteen] = tickets();
  assert.match(seven ?? '', /acme\/widgets#7Widgets need a lid S · verifiable flash-high failed → sonnet-high clean 3\.0% \$1\.20 ~\$2\.35/);
  assert.match(seven ?? '', /- · \$0\.00 · ~\$0\.25/);
  assert.match(seven ?? '', /3\.0% · \$1\.20 · ~\$2\.00/);
  assert.match(seven ?? '', /- · \$0\.00 · ~\$0\.10/);
  assert.match(seven ?? '', /sonnet-high3\.0% · \$0\.00 · ~\$2\.00/);
  assert.match(thirteen ?? '', /acme\/widgets#13Mystery cost unscored claude-code claude-sonnet-5-5 low - \$0\.00 ~\$0\.50/);
  assert.match(fourteen ?? '', /acme\/widgets#14One Attempt S · verifiable sonnet-high clean - \$0\.50 ~\$1\.00/);

  const maps = rowTexts(page.container, 'table.maps tbody tr');
  assert.match(maps[0] ?? '', /^acme\/widgets#500 Big map 2 2\.0% \$0\.00 ~\$6\.00$/);

  const flash = [...page.container.querySelectorAll<HTMLButtonElement>('table.tickets button')].find((button) => button.textContent === 'flash-high');
  assert.ok(flash, 'a Tier in the Tickets list is a button');
  await page.act(() => flash.click());
  await waitForText('Tickets through flash-high');
  assert.equal(tickets().length, 1);
  assert.match(tickets()[0] ?? '', /^acme\/widgets#7/);
  await page.unmount();
});

test('the notional dollar heading explains what it means in a popover', async () => {
  const page = await renderAt('/report', 'acme/widgets#13');
  const info = labelled(page.container, 'About ~notional $');
  await page.act(() => info.click());
  const tip = document.querySelector('[role="dialog"]');
  assert.ok(tip, 'the info popover opened');
  assert.match(tip.textContent ?? '', /not money/);
  assert.match(tip.textContent ?? '', /never added/);
  await page.act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  assert.equal(document.querySelector('[role="dialog"]'), null, 'Escape closes the popover');
  await page.unmount();
});

test('the Report window can be widened', async () => {
  const page = await renderAt('/report', 'last 7 days');
  await page.act(() => choose(page.container.querySelector<HTMLSelectElement>('select[aria-label="Window"]')!, '30'));
  await waitForText('last 30 days');
  await page.unmount();
});

function buttons(container: Element): string[] {
  return [...container.querySelectorAll('button')].map((entry) => entry.textContent ?? '');
}

async function press(page: Page, container: Element, label: string): Promise<void> {
  const match = [...container.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent === label);
  assert.ok(match, `there is a "${label}" button in: ${container.textContent ?? ''}`);
  await page.act(() => match.click());
}

/** Waits for a POST, and for the page to read `path` again after it. */
async function reread(path: string, sent: { path: string; body: unknown }): Promise<void> {
  await until(() => posted.some((entry) => entry.path === sent.path), `${sent.path} was posted`);
  assert.deepEqual(posted.find((entry) => entry.path === sent.path), sent);
  await until(() => fetched.includes(path), `${path} was read again`);
}

test('Needs you has one card per Attempt, a line with its own button for each thing it needs, and a plain ticket link', async () => {
  const page = await renderAt('/report', 'acme/widgets#12');
  const cards = [...page.container.querySelectorAll('.needs-you [data-needs]')].map((card) => card.getAttribute('data-needs'));
  assert.deepEqual(cards, ['att_skip', 'att_2', 'att_3', 'att_9']);
  const card = (attempt: string) => found(page.container, `.needs-you [data-needs="${attempt}"]`);
  const lines = (attempt: string) => [...card(attempt).querySelectorAll('[data-line]')].map((line) => line.getAttribute('data-line'));
  assert.deepEqual(lines('att_3'), ['disagreement', 'retro']);

  // Both sides of a disagreement are in view, with nothing to open.
  assert.equal(card('att_3').querySelector('details'), null);
  const disagreement = found(card('att_3'), '[data-line="disagreement"]');
  assert.match(disagreement.textContent ?? '', /Grade v1 failed: escalated/);
  assert.match(disagreement.textContent ?? '', /Grader assisted: the escalation was premature/);
  assert.deepEqual(buttons(disagreement), ['Grade v1 right', 'Grader right']);

  const retro = found(card('att_9'), '[data-line="retro"]');
  assert.match(retro.textContent ?? '', /environment Blame \(inferred\): tests hung on a port/);
  assert.deepEqual(buttons(retro), ['Start retro', 'Skip']);
  assert.match(found(card('att_3'), '[data-line="retro"]').textContent ?? '', /environment Blame \(mine\)/);
  // The transcript paths and the command to copy are gone: Start retro carries them.
  assert.doesNotMatch(page.container.textContent ?? '', /abc\.jsonl|Copy/);

  const link = found(card('att_9'), 'a[href="/projects/acme/widgets/tickets/20"]');
  assert.equal(link.textContent, 'Open ticket');
  assert.doesNotMatch(link.getAttribute('class') ?? '', /inline-flex|bg-primary|border-input/, 'a text link, not a button');
  await page.unmount();
});

test('Start retro, Skip and a Grade ruling post the Attempt and read Needs you again', async () => {
  for (const [attempt, label, sent] of [
    ['att_9', 'Start retro', { path: '/api/retro', body: { attempt: 'att_9' } }],
    ['att_9', 'Skip', { path: '/api/retro/skip', body: { attempt: 'att_9' } }],
    ['att_3', 'Grade v1 right', { path: '/api/ruling', body: { attempt: 'att_3', run: 'run_3', right: 'v1' } }],
    ['att_3', 'Grader right', { path: '/api/ruling', body: { attempt: 'att_3', run: 'run_3', right: 'grader' } }],
  ] as const) {
    const page = await renderAt('/report', 'acme/widgets#12');
    posted.length = 0;
    fetched.length = 0;
    await press(page, found(page.container, `.needs-you [data-needs="${attempt}"]`), label);
    await reread('/api/report?days=7', sent);
    if (label === 'Start retro') await waitForText('Opening in Orca');
    await page.unmount();
  }
});

test('after Start retro the page reads again to catch the session starting, with Skip still open', async () => {
  const page = await renderAt('/report', 'acme/widgets#12');
  const line = () => found(page.container, '.needs-you [data-needs="att_9"] [data-line="retro"]');
  posted.length = 0;
  fetched.length = 0;
  await press(page, line(), 'Start retro');
  await reread('/api/report?days=7', { path: '/api/retro', body: { attempt: 'att_9' } });
  await waitForText('Opening in Orca');
  const disabled = Object.fromEntries([...line().querySelectorAll('button')].map((button) => [button.textContent, button.disabled]));
  assert.deepEqual(disabled, { 'Start retro': true, Skip: false });

  // The wrapper records the start after Orca answers, so the first reading can be too early.
  fetched.length = 0;
  await until(() => fetched.includes('/api/report?days=7'), 'Needs you was read again later');
  await page.unmount();
});

test('Grade all grades from the page, says how many it is grading, and reads Needs you again when it finishes', async () => {
  const page = await renderAt('/report', 'acme/widgets#12');
  const row = () => found(page.container, '.needs-you [data-line="ungraded"]');
  assert.match(row().textContent ?? '', /2 Attempts ungraded/);
  posted.length = 0;

  await press(page, row(), 'Grade all');

  await waitForText('Grading 2…');
  assert.deepEqual(posted, [{ path: '/api/grade', body: {} }]);
  fetched.length = 0;
  grading = { running: null, failed: { attempt: null, message: 'att_3: usage limit reached' } };
  await until(() => fetched.includes('/api/report?days=7'), 'Needs you was read again');
  await waitForText('usage limit reached');
  assert.deepEqual(buttons(row()), ['Grade all']);
  grading = { running: null, failed: null };
  await page.unmount();
});

test('the Ticket detail shows the same lines under each Attempt, and a Grade button on an ungraded one', async () => {
  const page = await renderTicket('/projects/acme/widgets/tickets/50', 50, 'Waiting for a Review');
  const attempt = (id: string) => found(page.container, `[data-attempt="${id}"]`);
  const disagreement = found(attempt('att_50a'), '[data-line="disagreement"]');
  assert.match(disagreement.textContent ?? '', /Grade v1 clean: no hand commits, 1 follow-up turn/);
  assert.deepEqual(buttons(disagreement), ['Grade v1 right', 'Grader right']);
  assert.deepEqual(buttons(found(attempt('att_50a'), '[data-line="retro"]')), ['Start retro', 'Skip']);
  assert.equal(attempt('att_50a').querySelector('[data-line="ungraded"]'), null);
  assert.equal(attempt('att_50b').querySelector('[data-line="retro"]'), null);

  posted.length = 0;
  fetched.length = 0;
  await press(page, attempt('att_50a'), 'Skip');
  // Reading the Ticket again is what clears the line and its chip.
  await reread('/api/ticket?repo=acme%2Fwidgets&issue=50', { path: '/api/retro/skip', body: { attempt: 'att_50a' } });

  posted.length = 0;
  await press(page, attempt('att_50b'), 'Grade');
  await waitForText('Grading 1…');
  assert.deepEqual(posted, [{ path: '/api/grade', body: { attempt: 'att_50b' } }]);
  fetched.length = 0;
  grading = { running: null, failed: null };
  await until(() => fetched.includes('/api/ticket?repo=acme%2Fwidgets&issue=50'), 'the Ticket was read again');
  await page.unmount();
});

test('the quota heading says a dash means no figure could be made, not zero', async () => {
  const page = await renderAt('/report', 'acme/widgets#13');
  await page.act(() => labelled(page.container, 'About ~7d quota').click());
  const tip = document.querySelector('[role="dialog"]');
  assert.ok(tip, 'the quota info popover opened');
  assert.match(tip.textContent ?? '', /missing, not zero/);
  assert.match(tip.textContent ?? '', /cph statusline/);
  await page.act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  await page.unmount();
});

test('the Report says when no quota figure could be made for the window', async () => {
  const page = await renderAt('/report?days=90', 'last 90 days');
  assert.match(page.container.textContent ?? '', /No quota figure could be made for this window/);
  await page.unmount();
});

test('a board card, and a Wayfinder ticket under a map, links to its Ticket detail page', async () => {
  const page = await renderProject();
  const link = found(page.container, 'a[href="/projects/acme/widgets/tickets/40"]');
  assert.match(link.textContent ?? '', /#40 Still being built/);

  await page.act(() => link.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 })));
  await until(() => page.container.querySelector('[data-ticket="40"]') !== null, 'the detail route rendered');
  await page.unmount();

  const board = await renderProject();
  const child = found(board.container, '[data-child="14"] a[href="/projects/acme/widgets/tickets/14"]');
  await board.act(() => child.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 })));
  await waitForText('Pick a storage format');
  assert.ok(board.container.querySelector('[data-ticket="14"]'), 'a Wayfinder ticket links to its detail');
  await board.unmount();
});

test('the Ticket detail shows its stage, score, blockers, labels and the whole Attempt and Review history', async () => {
  const page = await renderTicket('/projects/acme/widgets/tickets/50', 50, 'Waiting for a Review');
  const text = page.container.textContent ?? '';
  for (const expected of [
    '#50 Waiting for a Review',
    'In review',
    'S · verifiable',
    'Starting Tier flash-high',
    'blocked by #3',
    'ready-for-agent',
    'PR #60',
    'retro candidate',
  ]) {
    assert.ok(text.includes(expected), `the detail shows "${expected}"; page text: ${text}`);
  }

  const attempts = [...page.container.querySelectorAll('[aria-label="Attempts"] [data-attempt]')].map((attempt) => attempt.getAttribute('data-attempt'));
  assert.deepEqual(attempts, ['att_50a', 'att_50b']);

  const first = found(page.container, '[data-attempt="att_50a"]');
  for (const expected of [
    'haiku-high',
    'claude-code:claude-haiku-5-5:high',
    'clean',
    'done',
    'Blame route',
    'took 20m',
    'Review on opus-medium',
    'assisted, took 12m',
    'fixed 2 · 3 judgement calls · applied 1',
  ]) {
    assert.ok(first.textContent?.includes(expected), `the first Attempt shows "${expected}": ${first.textContent ?? ''}`);
  }
  const second = found(page.container, '[data-attempt="att_50b"]');
  assert.ok(second.textContent?.includes('took 30m'), second.textContent ?? '');
  assert.equal((await attemptButton(page, page.container, 'att_50b')).disabled, false);
  await page.unmount();
});

test('the Ticket detail shows a cost section with every Planning session, Attempt and Review, and the totals', async () => {
  const page = await renderTicket('/projects/acme/widgets/tickets/50', 50, 'Waiting for a Review');
  const cost = found(page.container, '[aria-label="Cost"]');
  const text = cost.textContent ?? '';
  for (const expected of ['Planning', 'Attempts', 'Reviews', 'Total', '~$2.10']) {
    assert.ok(text.includes(expected), `the Cost section shows "${expected}": ${text}`);
  }

  const session = found(cost, '[data-session="ses_50"]');
  assert.ok(session.textContent?.includes('triage'), session.textContent ?? '');
  assert.ok(session.textContent?.includes('~$0.40'), session.textContent ?? '');

  const first = found(page.container, '[data-attempt="att_50a"]');
  assert.ok(first.textContent?.includes('~$0.50'), `the Attempt shows its cost: ${first.textContent ?? ''}`);
  assert.ok(first.textContent?.includes('~$0.60'), `the Review shows its cost: ${first.textContent ?? ''}`);
  await page.unmount();
});

test('a Ticket the board has dropped still renders its detail with an off the board note', async () => {
  const page = await renderTicket('/projects/acme/widgets/tickets/61', 61, 'Merged long ago');
  const text = page.container.textContent ?? '';
  assert.match(text, /Off the board/);
  assert.ok(text.includes('PR #65'), text);
  assert.ok(page.container.querySelector('[data-attempt="att_61"]'), 'its Attempt is still shown');
  assert.ok(text.includes('Worktree removed'), text);
  await page.unmount();
});

test('a kept worktree shows why on its card, and Remove anyway asks once before it forces it out', async () => {
  posted.length = 0;
  const page = await renderProject();
  await pickStage(page, 'Merged');
  const card = () => found(page.container, '[data-issue="61"]');
  const press = async (label: string) => {
    const target = [...card().querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === label);
    assert.ok(target, `the card has a "${label}" button`);
    await page.act(() => target.click());
  };
  assert.ok(card().textContent?.includes('Worktree kept: uncommitted changes'), card().textContent ?? '');

  await press('Remove anyway');
  assert.equal(posted.length, 0, 'nothing is removed before the second press');
  await press('Remove, losing that work');

  await until(() => posted.length === 1, 'the removal is sent');
  assert.deepEqual(posted, [{ path: '/api/worktree/remove', body: { repo: 'acme/widgets', issue: 61 } }]);
  await page.unmount();
});

test("a closed issue's kept worktree is a short row on the board, linking its Ticket, with its reason and Remove anyway", async () => {
  const path = '/api/board?repo=acme%2Fwidgets';
  const stubbed = STUB_API[path];
  STUB_API[path] = {
    ...board(null),
    keptWorktrees: [{ issue: 70, title: 'Dropped idea', url: 'https://github.com/acme/widgets/issues/70', reason: '#71 is still open', removable: true }],
  };
  posted.length = 0;
  try {
    const page = await renderProject();
    const row = found(page.container, '[data-kept="70"]');
    assert.ok(row.textContent?.includes('Dropped idea'), row.textContent ?? '');
    assert.ok(row.textContent?.includes('Worktree kept: #71 is still open'), row.textContent ?? '');
    assert.equal(row.querySelector('a')?.getAttribute('href'), '/projects/acme/widgets/tickets/70');
    const press = async (label: string) => {
      const target = [...row.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === label);
      assert.ok(target, `the row has a "${label}" button`);
      await page.act(() => target.click());
    };
    await press('Remove anyway');
    await press('Remove, losing that work');
    await until(() => posted.length === 1, 'the removal is sent');
    assert.deepEqual(posted, [{ path: '/api/worktree/remove', body: { repo: 'acme/widgets', issue: 70 } }]);
    await page.unmount();

    STUB_API[path] = {
      ...board(null),
      keptWorktrees: [
        { issue: 70, title: 'Dropped idea', url: 'https://github.com/acme/widgets/issues/70', reason: 'an Attempt is still running here', removable: false },
      ],
    };
    const held = await renderProject();
    const heldRow = found(held.container, '[data-kept="70"]');
    assert.ok(heldRow.textContent?.includes('Worktree kept: an Attempt is still running here'), heldRow.textContent ?? '');
    assert.equal(heldRow.querySelector('button'), null, 'no Remove anyway while an Attempt is in flight there');
    await held.unmount();
  } finally {
    STUB_API[path] = stubbed;
  }
});

test('a kept worktree shows on a card in any stage, with Remove anyway unless an Attempt is in flight in it', async () => {
  const path = '/api/board?repo=acme%2Fwidgets';
  const stubbed = STUB_API[path];
  const kept: Record<number, string> = { 1: 'a Planning session', 40: 'an Attempt', 50: 'a Review' };
  const base = board(null);
  STUB_API[path] = {
    ...base,
    tickets: base.tickets.map((item) =>
      item.issue in kept
        ? { ...item, worktreeKept: `${kept[item.issue]} is still running here`, worktreeRemovable: item.issue !== 40 }
        : item,
    ),
  };
  try {
    const page = await renderProject();
    for (const [issue, what] of Object.entries(kept)) {
      const card = found(page.container, `[data-issue="${issue}"]`);
      assert.ok(card.textContent?.includes(`Worktree kept: ${what} is still running here`), card.textContent ?? '');
      assert.equal(card.textContent?.includes('Remove anyway'), issue !== '40', card.textContent ?? '');
    }
    await page.unmount();
  } finally {
    STUB_API[path] = stubbed;
  }
});

test('a Ticket detail ends, abandons, escalates and marks its in-flight Attempt', async () => {
  posted.length = 0;
  const page = await renderTicket('/projects/acme/widgets/tickets/40', 40, 'Still being built');
  const row = () => found(page.container, '[data-attempt="att_40"]');

  await chooseAttemptAction(page, page.container, 'att_40', 'Done');
  await until(() => posted.length === 1, 'Done is sent at once');
  await chooseAttemptAction(page, page.container, 'att_40', 'Abandon');
  await page.act(() => control<HTMLButtonElement>(row(), 'End as abandoned').click());
  await chooseAttemptAction(page, page.container, 'att_40', 'Escalate');
  await page.act(() => control<HTMLButtonElement>(row(), 'Escalate now').click());
  await chooseAttemptAction(page, page.container, 'att_40', 'Mark');
  await page.act(() => choose(control(row(), 'Blame'), 'environment'));
  await page.act(() => control<HTMLButtonElement>(row(), 'Save mark').click());

  await until(() => posted.length === 4, 'all four actions are sent');
  assert.deepEqual(posted, [
    { path: '/api/end', body: { attempt: 'att_40', reason: 'done' } },
    { path: '/api/end', body: { attempt: 'att_40', reason: 'abandoned', blame: null } },
    { path: '/api/escalate', body: { attempt: 'att_40', to: null, note: null } },
    { path: '/api/mark', body: { attempt: 'att_40', blame: 'environment' } },
  ]);
  await page.unmount();
});

test("an in-flight Attempt's Review form says launching it ends the Attempt as done", async () => {
  const page = await renderProject();
  const forty = found(page.container, '[data-issue="40"]');

  await chooseAction(page, page.container, 40, 'Review');
  await waitForText('Router picks opus-medium');

  assert.ok(forty.textContent?.includes('Ends Attempt att_40 as done'), forty.textContent ?? '');
  await page.unmount();
});

test('a Ticket detail starts a Review of a reviewable Attempt', async () => {
  posted.length = 0;
  const page = await renderTicket('/projects/acme/widgets/tickets/50', 50, 'Waiting for a Review');

  await chooseAttemptAction(page, page.container, 'att_50b', 'Review');
  await waitForText('Router picks opus-medium');
  const row = found(page.container, '[data-attempt="att_50b"]');
  await page.act(() => control<HTMLButtonElement>(row, 'Launch Review').click());
  await waitForText('Review of att_50b on opus-medium. Opening in Orca');
  assert.deepEqual(posted, [{ path: '/api/review', body: { attempt: 'att_50b', tier: null } }]);
  await page.unmount();
});

test('a Ready or Planning Ticket acts from its detail page', async () => {
  posted.length = 0;
  const ready = await renderTicket('/projects/acme/widgets/tickets/6', 6, 'Knob falls off');
  await chooseAction(ready, ready.container, 6, 'Implement');
  await waitForText('Starts on sonnet-high');
  await ready.act(() => control<HTMLButtonElement>(ready.container, 'Launch').click());
  await waitForText('Opening in Orca');
  await ready.unmount();

  const planning = await renderTicket('/projects/acme/widgets/tickets/1', 1, 'Odd crash');
  await chooseAction(planning, planning.container, 1, 'Triage');
  await waitForText('Opening in Orca');
  assert.deepEqual(posted, [
    { path: '/api/launch', body: { repo: 'acme/widgets', issue: 6, kind: 'implement', size: null, verifiable: null, tier: null, route: null } },
    { path: '/api/planning', body: { button: 'triage', repo: 'acme/widgets', issue: 1 } },
  ]);
  await planning.unmount();
});

test('a Wayfinder ticket under its map is Grilled from its detail page, and is not called off the board', async () => {
  posted.length = 0;
  const page = await renderTicket('/projects/acme/widgets/tickets/14', 14, 'Pick a storage format');
  assert.doesNotMatch(page.container.textContent ?? '', /off the board/i);
  await page.act(() => labelled(page.container, 'Grill #14').click());
  await waitForText('Opening in Orca');
  assert.deepEqual(posted, [{ path: '/api/planning', body: { button: 'grill', repo: 'acme/widgets', map: 5, issue: 14 } }]);
  await page.unmount();
});

test('a board card in any stage links its PR, a Linked PR included', async () => {
  const page = await renderProject();
  const four = found(page.container, '[data-issue="4"]');
  assert.equal(four.getAttribute('data-ticket-stage'), 'ready');
  assert.equal(found(four, 'a[href="https://github.com/acme/widgets/pull/80"]').textContent, 'PR #80');
  const fifty = found(page.container, '[data-issue="50"]');
  assert.equal(fifty.getAttribute('data-ticket-stage'), 'in-review');
  assert.equal(found(fifty, 'a[href="https://github.com/acme/widgets/pull/60"]').textContent, 'PR #60');
  assert.equal(found(page.container, '[data-issue="1"]').querySelector('a[href*="/pull/"]'), null, 'no PR, no link');
  await page.unmount();
});

test("the Ticket detail shows the issue's description, then its comments oldest first, then Actions, Attempts and Cost", async () => {
  const page = await renderTicket('/projects/acme/widgets/tickets/50', 50, 'Waiting for a Review');
  await waitForText('First thought');
  const sections = [...page.container.querySelectorAll('article > section')].map((section) => section.getAttribute('aria-label'));
  assert.deepEqual(sections, ['Description', 'Comments', 'Actions', 'Attempts', 'Cost']);

  const description = found(page.container, '[aria-label="Description"]');
  assert.equal(found(description, 'strong').textContent, 'review', 'the description is rendered HTML');
  assert.equal(description.querySelector('button'), null, 'a short description has no show more');

  const comments = found(page.container, '[aria-label="Comments"]');
  const older = found(comments, 'a[href="https://github.com/acme/widgets/issues/50"]');
  assert.equal(older.textContent, '148 older comments on GitHub');
  const items = [...comments.querySelectorAll('[data-comment]')];
  assert.deepEqual(items.map((item) => item.querySelector('.issue-html')?.textContent), ['First thought', 'Second thought']);
  assert.ok(items[0]!.textContent?.includes('alice'), items[0]!.textContent ?? '');
  assert.ok(items[1]!.textContent?.includes('ghost'), 'a deleted account shows as ghost');
  const stamp = found(items[0]!, 'a[href="https://github.com/acme/widgets/issues/50#issuecomment-1"]');
  assert.ok(stamp.querySelector('time[datetime="2026-11-20T10:00:00Z"]'), 'the relative time links to the comment');
  await page.unmount();
});

test("the Ticket detail lists every PR once: its Attempts' PRs and its Linked PRs, with number, title and state", async () => {
  const page = await renderTicket('/projects/acme/widgets/tickets/50', 50, 'Waiting for a Review');
  await waitForText('Hand-made fix');
  const prs = [...page.container.querySelectorAll('[aria-label="PRs"] li')].map((item) =>
    [...item.children].map((part) => part.textContent).join(' '),
  );
  assert.deepEqual(prs, ['PR #62 Hand-made fix merged', 'PR #60 Review the widget open']);
  found(page.container, '[aria-label="PRs"] a[href="https://github.com/acme/widgets/pull/62"]');
  await page.unmount();
});

test('a long description is collapsed behind show more', async () => {
  const page = await renderTicket('/projects/acme/widgets/tickets/6', 6, 'Knob falls off');
  await waitForText('The knob falls off when turned.');
  const description = found(page.container, '[aria-label="Description"]');
  const toggle = found(description, 'button') as HTMLButtonElement;
  assert.equal(toggle.textContent, 'Show more');
  assert.equal(found(description, '[data-collapsed]').getAttribute('data-collapsed'), 'true');
  await page.act(() => toggle.click());
  assert.equal(toggle.textContent, 'Show less');
  assert.equal(found(description, '[data-collapsed]').getAttribute('data-collapsed'), 'false');
  assert.ok(found(page.container, '[aria-label="Comments"]').textContent?.includes('No comments'));
  await page.unmount();
});

test('when the issue cannot be read, the Ticket detail still shows the rest, with an error and a GitHub link', async () => {
  const page = await renderTicket('/projects/acme/widgets/tickets/40', 40, 'Still being built');
  await waitForText('no stub for /api/ticket/issue');
  const failed = found(page.container, '[aria-label="Issue"]');
  found(failed, 'a[href="https://github.com/acme/widgets/issues/40"]');
  const sections = [...page.container.querySelectorAll('article > section')].map((section) => section.getAttribute('aria-label'));
  assert.deepEqual(sections, ['Issue', 'Actions', 'Attempts', 'Cost']);
  assert.ok(page.container.textContent?.includes('#40 Still being built'));
  await page.unmount();
});

test("the Ticket detail rereads the issue from GitHub when the tab regains focus", async () => {
  fetched.length = 0;
  const page = await renderTicket('/projects/acme/widgets/tickets/50', 50, 'Waiting for a Review');
  await waitForText('First thought');
  const reads = () => fetched.filter((path) => path === '/api/ticket/issue?repo=acme%2Fwidgets&issue=50').length;
  assert.equal(reads(), 1, 'the description, comments and PR list share one read');

  await page.act(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    window.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    window.dispatchEvent(new Event('visibilitychange'));
  });
  await until(() => reads() === 2, 'focus reads the issue again');
  await page.unmount();
});

test('an open page shows a failed update in one line and reloads once cph ui restarts on a new build', async () => {
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { UpdateBanner } = await import('../src/update-banner.tsx');
  const old = 'a'.repeat(40);
  const broken = 'b'.repeat(40);
  versionStatus = { version: old, failedUpdate: null };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let reloads = 0;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <UpdateBanner reload={() => (reloads += 1)} />
      </QueryClientProvider>,
    );
  });
  await until(() => queryClient.getQueryData(['version']) !== undefined, 'the version was read');
  assert.equal(container.textContent, '');

  versionStatus = { version: old, failedUpdate: { to: broken, running: old, message: 'tsc failed' } };
  await act(async () => queryClient.invalidateQueries({ queryKey: ['version'] }));
  await until(() => (container.textContent ?? '') !== '', 'the banner shows');
  assert.equal(container.textContent, 'Update to bbbbbbb failed to build — still running aaaaaaa');
  assert.equal(reloads, 0);

  versionStatus = { version: 'c'.repeat(40), failedUpdate: null };
  await act(async () => queryClient.invalidateQueries({ queryKey: ['version'] }));
  await until(() => reloads === 1, 'the page reloads');

  await act(async () => root.unmount());
  container.remove();
  versionStatus = null;
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The header's quota readout once it has rendered, and each window's row text. */
async function quotaRows(container: HTMLElement): Promise<{ readout: Element; rows: Record<string, Element> }> {
  await until(() => container.querySelector('header [aria-label="Claude quota"]') !== null, 'the quota readout shows');
  const readout = container.querySelector('header [aria-label="Claude quota"]')!;
  const rows = Object.fromEntries([...readout.querySelectorAll('[data-window]')].map((row) => [row.getAttribute('data-window'), row]));
  return { readout, rows };
}

const words = (element: Element | null | undefined): string => (element?.textContent ?? '').replace(/\s+/g, ' ').trim();

test("every page's header shows each window's Headroom meter, % left and reset, with the exact reset in a tooltip", async (t) => {
  t.after(() => (quotaReadout = null));
  const now = Date.now();
  const fiveReset = new Date(now + 2 * HOUR + 14 * MINUTE + 30_000).toISOString();
  const sevenReset = new Date(now + 76 * HOUR + 30_000).toISOString();
  quotaReadout = {
    sampledAt: new Date(now - 40 * MINUTE).toISOString(),
    outdated: true,
    fiveHour: { level: 'critical', headroomPct: 8.4, estimate: true, pacePct: 44.8, willGoUnused: false, resetsAt: fiveReset },
    sevenDay: { level: 'ahead', headroomPct: 72, estimate: false, pacePct: 45.2, willGoUnused: true, resetsAt: sevenReset },
  };
  for (const [path, ready] of [['/recent', 'Ended Attempts'], ['/projects/acme/widgets', '#4 Add the knob']] as const) {
    const page = await renderAt(path, ready);
    const { readout, rows } = await quotaRows(page.container);
    assert.equal(readout.previousElementSibling?.getAttribute('aria-label'), 'Primary', 'the readout follows the primary nav');

    assert.equal(words(rows['5h']), '5h ~8.4% left resets in 2h 14m');
    assert.equal(words(rows['7d']), '7d 72% left resets in 3d 4h');
    const meters = [...readout.querySelectorAll('[role="meter"]')];
    assert.deepEqual(
      meters.map((meter) => [meter.getAttribute('aria-label'), meter.getAttribute('aria-valuenow'), meter.getAttribute('aria-valuemin'), meter.getAttribute('aria-valuemax')]),
      [
        ['5h Headroom', '8.4', '0', '100'],
        ['7d Headroom', '72', '0', '100'],
      ],
    );
    assert.equal(readout.querySelector('[data-window="5h"] [data-reset]')?.getAttribute('title'), new Date(fiveReset).toLocaleString());
    assert.match(rows['7d']!.querySelector('[data-headroom]')?.getAttribute('title') ?? '', /consider a Claude Tier/);
    assert.match(words(readout), /as of 40m ago/);
    await page.unmount();
  }
});

/** Renders a header whose one quota row is a fresh 7d window, three days from its reset. */
async function renderSevenDay(level: 'onPace' | 'ahead', headroomPct: number) {
  const now = Date.now();
  const resetsAt = new Date(now + 72 * HOUR).toISOString();
  quotaReadout = {
    sampledAt: new Date(now).toISOString(),
    outdated: false,
    fiveHour: null,
    sevenDay: { level, headroomPct, estimate: false, pacePct: 42.857, willGoUnused: false, resetsAt },
  };
  const page = await renderAt('/recent', 'Ended Attempts');
  const { rows } = await quotaRows(page.container);
  return { page, rows };
}

test("a meter marks Pace with a tick that says so on hover and to a screen reader", async (t) => {
  t.after(() => (quotaReadout = null));
  const { page, rows } = await renderSevenDay('onPace', 40);
  const tick = found(rows['7d'] as HTMLElement, '[data-pace]');
  assert.equal((tick as HTMLElement).style.left, '42.857%');
  assert.equal(tick.getAttribute('title'), 'pace: 43% left');
  assert.equal(found(rows['7d'] as HTMLElement, '[role="meter"]').getAttribute('aria-valuetext'), '40% left, pace: 43% left');
  assert.equal(rows['7d']!.querySelector('[data-headroom]')?.getAttribute('title'), null, 'only ahead has a tooltip');
  await page.unmount();
});

test('a window ahead of Pace without quota about to go to waste says by how many points', async (t) => {
  t.after(() => (quotaReadout = null));
  const { page, rows } = await renderSevenDay('ahead', 70);
  assert.equal(rows['7d']!.querySelector('[data-headroom]')?.getAttribute('title'), 'room to spare: 27 points over pace');
  await page.unmount();
});

test('a window whose reset passed since the last sample says so with a muted bar, not a percentage; a fresh sample has no "as of"', async (t) => {
  t.after(() => (quotaReadout = null));
  const now = Date.now();
  quotaReadout = {
    sampledAt: new Date(now - 2 * HOUR).toISOString(),
    outdated: false,
    fiveHour: { level: 'critical', headroomPct: 6, estimate: false, pacePct: 100, willGoUnused: false, resetsAt: new Date(now + 5 * HOUR + 30_000).toISOString() },
    sevenDay: { level: 'stale', resetsAt: new Date(now - HOUR).toISOString() },
  };
  const page = await renderAt('/recent', 'Ended Attempts');
  const { readout, rows } = await quotaRows(page.container);
  assert.equal(words(rows['7d']), '7d reset 1h ago, no reading since');
  assert.equal(rows['7d']!.querySelector('[role="meter"]'), null);
  assert.equal(rows['7d']!.querySelector('[data-pace]'), null, 'a stale row has no Pace tick');
  assert.equal(words(rows['5h']), '5h 6% left resets in 5h 0m');
  assert.doesNotMatch(words(readout), /as of/);
  await page.unmount();
});

test('with no quota samples the header shows no readout, and the readout is read again every minute', async () => {
  const { quotaQuery } = await import('../src/api.ts');
  assert.equal(quotaQuery.refetchInterval, 60_000);

  const before = fetched.filter((path) => path === '/api/quota').length;
  const page = await renderAt('/recent', 'Ended Attempts');
  await until(() => fetched.filter((path) => path === '/api/quota').length > before, 'the quota was read');
  await page.act(() => undefined);
  assert.ok(page.container.querySelector('header nav[aria-label="Primary"]'), 'the header rendered');
  assert.equal(page.container.querySelector('[aria-label="Claude quota"]'), null);
  await page.unmount();
});

test("the header shows cph's gh calls this hour beside GitHub's remaining budget, and a banner only while blocked", async (t) => {
  t.after(() => {
    githubStatus = { calls: 12, remaining: 3400, limit: 5000, resetAt: null, blockedUntil: null };
  });
  const page = await renderAt('/recent', 'Ended Attempts');
  await until(() => page.container.querySelector('[aria-label="GitHub"]') !== null, 'the GitHub readout rendered');
  assert.deepEqual(
    [...(page.container.querySelector('[aria-label="GitHub"]')?.children ?? [])].map(words),
    ['cph 12 calls', 'GitHub 3,400 / 5,000'],
  );
  assert.equal(page.container.querySelector('[role="status"].danger'), null, 'no banner while GitHub answers');
  await page.unmount();

  const until1 = new Date(2026, 11, 11, 15, 7).toISOString();
  githubStatus = { calls: 80, remaining: 0, limit: 5000, resetAt: until1, blockedUntil: until1 };
  const blocked = await renderAt('/recent', 'Ended Attempts');
  await until(() => words(blocked.container).includes('GitHub limit, back at 15:07'), 'the banner names when GitHub is back');
  await blocked.unmount();
});

test('an action invalidates the issue content of the Ticket it touched, and no other Ticket\'s', async () => {
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
  const { act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { useInvalidateAfterAction } = await import('../src/invalidate.ts');
  const { issueContentQuery } = await import('../src/api.ts');
  const queryClient = new QueryClient();
  for (const issue of [50, 6]) {
    queryClient.setQueryData(issueContentQuery('acme/widgets', issue).queryKey, { number: issue });
  }
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  let invalidate: ReturnType<typeof useInvalidateAfterAction> | undefined;
  const Probe = () => {
    invalidate = useInvalidateAfterAction();
    return null;
  };
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Probe)));
  });
  const stale = (issue: number): boolean | undefined =>
    queryClient.getQueryState(issueContentQuery('acme/widgets', issue).queryKey)?.isInvalidated;

  await act(async () => invalidate?.({ repo: 'acme/widgets', issue: 50 }));
  assert.equal(stale(50), true);
  assert.equal(stale(6), false);
  await act(async () => root.unmount());
});

/** How many times the page read a path whose GET starts with this. */
function readsOf(prefix: string): number {
  return fetched.filter((path) => path.startsWith(prefix)).length;
}

test('the revision is polled about every 30s while visible, and on focus and reconnect', async () => {
  const { changesQuery } = await import('../src/api.ts');
  assert.equal(changesQuery.refetchInterval, 30_000);
  assert.equal(changesQuery.refetchIntervalInBackground, false);
  assert.equal(changesQuery.refetchOnWindowFocus, 'always');
  assert.equal(changesQuery.refetchOnReconnect, 'always');
  assert.equal(changesQuery.retry, false, 'a failed check waits for the next tick');
});

test('when the revision moves the page rereads the board, the Ticket and In flight; when it stays, nothing', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  const { createMemoryHistory } = await import('@tanstack/react-router');
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { App, createAppRouter } = await import('../src/app.tsx');

  revision = 'rev-1';
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  document.body.append(container);
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/projects/acme/widgets/tickets/40'] }));
  const root = createRoot(container);
  await act(async () => {
    root.render(<App router={router} queryClient={queryClient} />);
  });
  await until(() => container.querySelector('[data-ticket="40"]') !== null, 'the Ticket rendered');
  await until(() => readsOf('/api/changes') > 0, 'the revision was asked for');

  // A board read the page made earlier, still in the cache.
  const { boardQuery } = await import('../src/api.ts');
  await queryClient.fetchQuery(boardQuery('acme/widgets'));
  const counts = () => [readsOf('/api/board?'), readsOf('/api/ticket?'), readsOf('/api/in-flight')];
  const before = counts();
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: ['changes'] });
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(counts(), before, 'the same revision rereads nothing');

  revision = 'rev-2';
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: ['changes'] });
  });
  await until(() => readsOf('/api/ticket?') > before[1]! && readsOf('/api/in-flight') > before[2]!, 'the Ticket and In flight were read again');
  assert.equal(queryClient.getQueryState(boardQuery('acme/widgets').queryKey)?.isInvalidated, true, 'the board is marked for a reread');

  // A failed check costs nothing but that check.
  const saved = revision;
  revision = undefined as unknown as string;
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: ['changes'] }).catch(() => {});
  });
  revision = saved;
  assert.ok(container.querySelector('[data-ticket="40"]'), 'the page still shows the Ticket');

  await act(async () => root.unmount());
  container.remove();
});

test('a Finished chip shows on the card, the In flight list and the Ticket history, for an Attempt and a Review', async () => {
  const page = await renderProject();
  await waitForText('At the top');
  const card = (issue: number) => found(page.container, `[data-issue="${issue}"]`);
  assert.match(card(41).textContent ?? '', /Finished/);
  assert.match(card(51).textContent ?? '', /Finished/);
  assert.doesNotMatch(card(40).textContent ?? '', /Finished/);
  assert.match(found(page.container, '[data-attempt="att_top"]').textContent ?? '', /Finished/);
  assert.doesNotMatch(found(page.container, '[data-attempt="att_1"]').textContent ?? '', /Finished/);
  await page.unmount();

  const attemptPage = await renderTicket('/projects/acme/widgets/tickets/40', 40, 'Still being built');
  assert.match(found(attemptPage.container, '[data-ticket="40"] [data-attempt="att_40"]').textContent ?? '', /Finished/);
  await attemptPage.unmount();

  const reviewPage = await renderTicket('/projects/acme/widgets/tickets/51', 51, 'Under Review');
  assert.match(found(reviewPage.container, '[data-review="rev_51"]').textContent ?? '', /Finished/);
  await reviewPage.unmount();
});

test('the PRs page groups Outside PRs, and Review starts a Walkthrough unless one is under way', async () => {
  const page = await renderAt('/prs', 'Their change 71');
  const text = page.container.textContent ?? '';
  for (const expected of ['Needs review 2', 'Waiting on author 1', 'Drafts and bots 1', 'Kept: uncommitted changes', 'I changes requested', 'I approved']) {
    assert.ok(text.includes(expected), `the PRs page shows "${expected}"; page text: ${text}`);
  }
  const row = (number: number) => found(page.container, `[data-pr="acme/widgets#${number}"]`);
  const chips = (number: number) => [...row(number).querySelectorAll('[data-slot="badge"]')].map((chip) => chip.textContent);
  assert.deepEqual(chips(71), ['requested', 'draft review']);
  assert.deepEqual(chips(72), ['fork', 'Reviewing']);
  const button = (number: number) => [...row(number).querySelectorAll<HTMLButtonElement>('button')].at(-1)!;
  assert.equal(button(71).textContent, 'Review');
  assert.equal(button(72).textContent, 'Review again');
  assert.equal(button(72).disabled, true, 'a Walkthrough under way disables Review');
  assert.equal(found(page.container, 'details[aria-label="Drafts and bots"]').hasAttribute('open'), false, 'drafts and bots fold away');

  posted.length = 0;
  await page.act(() => button(71).click());
  await waitForText('Opened /review-pr 71 in Orca');
  assert.deepEqual(posted, [{ path: '/api/prs/review', body: { repo: 'acme/widgets', pr: 71 } }]);
  await page.unmount();
});
