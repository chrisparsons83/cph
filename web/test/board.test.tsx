import assert from 'node:assert/strict';
import { test } from 'node:test';

import { STAGE_BUTTONS, STUB_API, board, readiness } from './helpers/fixtures.ts';
import { button, chips, choose, chooseAction, chooseAttemptAction, control, fetched, found, issues, labelled, offered, pickStage, posted, renderProject, resize, stageGroup, until, usePage, waitForText } from './helpers/page.ts';

/** The error POST /api/launch answers with, or null to launch. */
let launchError: string | null = null;

usePage({ launchError: () => launchError });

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

/** The groups the board shows, in order, each with its cards and rows: `#n` for a card, `wn` for a Wayfinder row. */
function groups(container: Element): Array<[string, string[]]> {
  return [...container.querySelectorAll('[data-group]')].map((group) => [
    group.getAttribute('data-group') ?? '',
    [...group.querySelectorAll('[data-issue], [data-child]')].map((entry) =>
      entry.hasAttribute('data-issue') ? `#${entry.getAttribute('data-issue')}` : `w${entry.getAttribute('data-child')}`,
    ),
  ]);
}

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

test("a card's PR readiness is one chip: the first reason, how many more, and all of them in its title", async () => {
  const cases: Array<[ReturnType<typeof readiness>, string, string]> = [
    [readiness('ready', 'Ready to merge'), 'Ready to merge', 'Ready to merge'],
    [readiness('waiting', 'CI running'), 'CI running', 'CI running'],
    [readiness('blocked', 'CI failed', 'Conflicts'), 'CI failed +1', 'CI failed, Conflicts'],
    [readiness('unknown', 'PR status unknown'), 'PR status unknown', 'PR status unknown'],
    [readiness('merged', 'Merged on GitHub'), 'Merged on GitHub · Refresh', 'Merged on GitHub. Refresh the board to collect it.'],
    [readiness('closed', 'Closed on GitHub'), 'Closed on GitHub · Refresh', 'Closed on GitHub. Refresh the board to collect it.'],
  ];
  for (const [prReadiness, text, title] of cases) {
    await withCard(60, { prReadiness }, async () => {
      const page = await renderProject();
      const chip = found(page.container, '[data-issue="60"] [data-pr-readiness]');
      assert.equal(chip.textContent, text);
      assert.equal(chip.getAttribute('title'), title);
      assert.equal(chip.getAttribute('data-pr-readiness'), prReadiness.verdict);
      // Open PR stays the card's main action.
      assert.equal((await offered(page, found(page.container, '[data-issue="60"]'), 60))?.main, 'Open PR');
      await page.unmount();
    });
  }
});

test('a card with no open PR to judge has no readiness chip', async () => {
  const page = await renderProject();
  assert.equal(page.container.querySelector('[data-pr-readiness]'), null);
  await page.unmount();
});
