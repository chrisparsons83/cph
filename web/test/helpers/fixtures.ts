export const SONNET = { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' };
export const OPUS = { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' };
export const FLASH = { harness: 'dsh-tui', model: 'deepseek-flash', effort: 'high' };
export const LADDER = [
  { name: 'flash-high', route: FLASH },
  { name: 'haiku-high', route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' } },
  { name: 'sonnet-high', route: SONNET },
  { name: 'opus-medium', route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' } },
  { name: 'opus-high', route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'high' } },
];
export const EFFORTS = { 'claude-code': ['low', 'medium', 'high', 'xhigh', 'max'], 'dsh-tui': ['off', 'low', 'high', 'max'] };

/** Work whose Harness is running, or that is over: nothing to resume. */
export const NO_RESUME = { available: false, reason: 'its Harness may still be running' };
export const CAN_RESUME = { available: true, reason: null };

export const HEADROOM = {
  sevenDay: { usedPct: 20, headroomPct: 80, resetsAt: '2026-11-24T10:00:00.000Z', hoursToReset: 10 },
  hint: true,
  summary: '7d Headroom 80% left, resets in 10h - consider a Claude Tier',
};

export function stubPick(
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

export const ZERO = { sevenDayPct: null, sevenDayMeasured: 0, deepseekUSD: 0, notionalCostUSD: 0, unpricedTokens: 0 };
export const COUNTS = { attempts: 0, viaEscalation: 0, clean: 0, assisted: 0, failed: 0, done: 0, escalated: 0, abandoned: 0, open: 0, unmarked: 0, overrides: 0 };

/** A report model as /api/report answers, over `days`. */
export function report(days: number) {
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
export const NO_LINES = { disagreement: null, retroCandidate: null, awaitsGrading: false };

/** One Ticket as /api/ticket answers it: the board's fields plus its whole history. */
export function detail(issue: number, title: string, stage: string, patch: Record<string, unknown> = {}) {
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

export const REVIEW_50 = {
  id: 'rev_50a',
  attempt: 'att_50a',
  tier: 'opus-medium',
  route: OPUS,
  open: false,
  startedAt: '2026-11-22T10:00:00.000Z',
  endedAt: '2026-11-22T10:12:00.000Z',
  elapsedMs: 12 * 60_000,
  grade: 'assisted',
  result: { fixed: 2, judgementCalls: 3, applied: 1, defects: 1 },
  finished: false,
  resume: NO_RESUME,
  interrupted: false,
};

/** Issue #50 as /api/ticket/issue answers: 150 comments, of which the newest 100 came back (two shown here). */
export const ISSUE_50 = {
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
export const ISSUE_6 = {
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
export const DETAIL_50 = detail(50, 'Waiting for a Review', 'in-review', {
  labels: ['ready-for-agent', 'size:s', 'verifiable:yes', 'bug'],
  score: { size: 'S', verifiable: true, unscored: false },
  startingTier: { name: 'flash-high', route: FLASH },
  blockers: { allClosed: false, open: [{ number: 3, title: 'Wiring' }] },
  path: [
    { attempt: 'att_50a', rowName: 'sonnet-high', grade: 'clean', endReason: 'done', open: false, needsMark: false },
    { attempt: 'att_50b', rowName: 'sonnet-high', grade: 'clean', endReason: 'done', open: false, needsMark: false },
  ],
  review: { id: null, attempt: 'att_50b', open: false, tier: null, route: null, available: true, reason: null, resume: null, interrupted: false },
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
export const DETAIL_61 = detail(61, 'Merged long ago', 'merged', {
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
export const DETAIL_40 = detail(40, 'Still being built', 'implementing', {
  elapsedMs: (2 * 60 + 5) * 60_000,
  attempt: acting(40),
  attempts: [{ ...acting(40, { finished: true }), grade: null, elapsedMs: (2 * 60 + 5) * 60_000, pr: null, cost: { ...ZERO }, reviewRun: null, ...NO_LINES }],
});

/** A Ticket whose Review is in flight and has said it is complete. */
export const DETAIL_51 = detail(51, 'Under Review', 'in-review', {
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
export const DETAIL_6 = detail(6, 'Knob falls off', 'ready', {
  labels: ['ready-for-agent', 'bug'],
  path: [step(6, { grade: 'failed', endReason: 'escalated' })],
  lastOutcome: 'escalated',
  needsYou: { unmarked: false, graderDisagreement: false, retroCandidate: true },
});

/** A Planning Ticket, with the Planning button on its detail page. */
export const DETAIL_1 = detail(1, 'Odd crash', 'planning', { labels: ['needs-triage'] });

/** A Wayfinder ticket the board lists under its map, so it has no card of its own. */
export const DETAIL_14 = detail(14, 'Pick a storage format', 'planning', { labels: ['wayfinder'], onBoard: true, map: 5 });

/** One Outside PR as /api/prs answers. */
export function outsidePr(number: number, group: string, patch: Record<string, unknown> = {}) {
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
export const PRS_PAGE = {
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

export const STUB_API: Record<string, unknown> = {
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
        resume: NO_RESUME,
        interrupted: false,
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
        resume: NO_RESUME,
        interrupted: false,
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
        resume: NO_RESUME,
        interrupted: false,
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
        resume: NO_RESUME,
        interrupted: false,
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
        resume: NO_RESUME,
        interrupted: false,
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
        resume: NO_RESUME,
        interrupted: false,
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
        resume: NO_RESUME,
        interrupted: false,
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

export function link(number: number, title: string, labels: string[] = []) {
  return { title, url: `https://github.com/acme/widgets/issues/${number}`, labels };
}

/** One Ticket as /api/board answers with it. */
export function ticket(issue: number, title: string, stage: string, patch: Record<string, unknown> = {}) {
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
    prReadiness: null,
    container: null,
    wayfinder: false,
    ...patch,
  };
}

/** A card's PR readiness; the page shows only the verdict and reasons, so no facts. */
export function readiness(verdict: string, ...reasons: string[]) {
  return { verdict, reasons, facts: null };
}

/** The card's PR link a board read derives from the Attempt's PR, when a test gives one. */
export function cardPrLink(pr: unknown): { number: number | null; url: string | null } | null {
  if (typeof pr !== 'object' || pr === null) return null;
  const { number, url } = pr as { number: number | null; url: string | null };
  return { number, url };
}

/** The Attempt a board card acts on: in flight on haiku-high unless patched. */
export function acting(issue: number, patch: Record<string, unknown> = {}) {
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
    resume: NO_RESUME,
    interrupted: false,
    escalation: { refused: null, tiers: ['sonnet-high', 'opus-medium', 'opus-high'] },
    finished: false,
    needsMark: false,
    blame: null,
    note: null,
    ...patch,
  };
}

/** An ended Attempt as a board card acts on it. */
export function over(issue: number, endReason: string | null, reason: string | null) {
  return acting(issue, {
    endedAt: '2026-11-21T10:30:00.000Z',
    inFlight: false,
    endReason,
    review: { available: reason === null, reason },
    resume: NO_RESUME,
    interrupted: false,
    escalation: null,
  });
}

/** One step of a Ticket's Attempt path. */
export function step(issue: number, patch: Record<string, unknown> = {}) {
  return { attempt: `att_${issue}`, rowName: 'haiku-high', grade: null, endReason: 'done', open: false, needsMark: false, ...patch };
}

/** The Project board /api/board answers with, last observed at `asOf`. */
export function board(asOf: string | null) {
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
          id: 'rev_51',
          resume: NO_RESUME,
          interrupted: false,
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

/** The stage table of #136, over the board fixture's Tickets. */
export const STAGE_BUTTONS: Array<[number, string, { main: string; more: string[] | null } | null]> = [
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
