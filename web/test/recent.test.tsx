import assert from 'node:assert/strict';
import { test } from 'node:test';

import { attemptButton, attemptMenu, buttons, chips, choose, chooseAction, chooseAttemptAction, control, fetched, found, menuItem, menuItems, pickStage, posted, press, renderAt, renderProject, reread, resize, until, usePage, waitForText } from './helpers/page.ts';

/** What /api/grading answers; POST /api/grade starts a run and a test ends it. */
let grading: { running: { attempt: string | null; attempts: number } | null; failed: { attempt: string | null; message: string } | null } = {
  running: null,
  failed: null,
};

usePage({ grading: { get: () => grading, set: (value) => { grading = value; } } });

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

test('Recent is its own page, linked from the nav beside Board and Report', async () => {
  const page = await renderProject();
  await waitForText('#4 Add the knob');
  assert.equal(page.container.querySelector('[data-attempt="att_2"]'), null, 'Recent is not on the board');

  const nav = found(page.container, 'nav[aria-label="Primary"]');
  assert.deepEqual([...nav.querySelectorAll('a')].map((link) => link.textContent), ['Board', 'Recent', 'Report']);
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

test("an in-flight Attempt's Review form says launching it ends the Attempt as done", async () => {
  const page = await renderProject();
  const forty = found(page.container, '[data-issue="40"]');

  await chooseAction(page, page.container, 40, 'Review');
  await waitForText('Router picks opus-medium');

  assert.ok(forty.textContent?.includes('Ends Attempt att_40 as done'), forty.textContent ?? '');
  await page.unmount();
});
