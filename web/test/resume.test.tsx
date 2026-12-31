import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { BoardTicket } from '../src/api.ts';
import { CAN_RESUME, REVIEW_50, STUB_API, board, detail } from './helpers/fixtures.ts';
import { chooseAction, chooseAttemptAction, found, offered, posted, refuseResumes, renderProject, renderTicket, usePage, waitForText } from './helpers/page.ts';

usePage();

type Card = BoardTicket;

/** One card's button on the board and on its Ticket detail page, which must agree; then `act` on the card. */
async function onCard(issue: number, patch: (card: Card) => Partial<Card>, expected: { main: string; more: string[] | null }, interrupted: boolean): Promise<void> {
  const base = board(null) as unknown as { tickets: Card[] };
  const card = base.tickets.find((item) => item.issue === issue)!;
  const patched = { ...card, ...patch(card) } as Card;
  const boardPath = '/api/board?repo=acme%2Fwidgets';
  const path = `/api/ticket?repo=acme%2Fwidgets&issue=${issue}`;
  const stubbed = { board: STUB_API[boardPath], detail: STUB_API[path] };
  STUB_API[boardPath] = { ...base, tickets: base.tickets.map((item) => (item.issue === issue ? patched : item)) };
  STUB_API[path] = detail(issue, card.title, card.stage, { ...patched });
  try {
    const project = await renderProject();
    const scope = found(project.container, `[data-issue="${issue}"]`);
    assert.deepEqual(await offered(project, scope, issue), expected, `#${issue} on the board`);
    assert.equal(scope.querySelector('[data-interrupted]') !== null, interrupted, `#${issue}'s chip`);
    posted.length = 0;
    await chooseAction(project, project.container, issue, 'Resume');
    await waitForText('Opening in Orca');
    await project.unmount();

    const page = await renderTicket(`/projects/acme/widgets/tickets/${issue}`, issue, card.title);
    assert.deepEqual(await offered(page, found(page.container, 'section[aria-label="Actions"]'), issue), expected, `#${issue}'s page`);
    await page.unmount();
  } finally {
    STUB_API[boardPath] = stubbed.board;
    if (stubbed.detail === undefined) delete STUB_API[path];
    else STUB_API[path] = stubbed.detail;
  }
}

const review = (card: Card, patch: object): Partial<Card> => ({ review: { ...card.review!, id: 'rev_x', resume: CAN_RESUME, ...patch } });

test('an Interrupted Attempt has Resume as its main button, and the rest behind the chevron', async () => {
  await onCard(40, (card) => ({ attempt: { ...card.attempt!, resume: CAN_RESUME, interrupted: true } }), { main: 'Resume', more: ['Review', 'Done', 'Escalate', 'Abandon', 'Mark'] }, true);
  assert.equal(posted[0]?.path, '/api/resume');
  assert.equal((posted[0]?.body as { family: string }).family, 'attempt');
});

test('an Attempt ended by a closed tab has Resume as its main button, and Mark behind the chevron', async () => {
  await onCard(52, (card) => ({ attempt: { ...card.attempt!, resume: CAN_RESUME } }), { main: 'Resume', more: ['Mark'] }, false);
});

test('a Review that is not running has Resume as its main button until the PR is open, then behind the chevron', async () => {
  await onCard(50, (card) => review(card, { open: false }), { main: 'Resume', more: null }, false);
  assert.deepEqual(posted, [{ path: '/api/resume', body: { family: 'review', id: 'rev_x' } }]);
  await onCard(51, (card) => review(card, { interrupted: true }), { main: 'Resume', more: null }, true);
  await onCard(60, (card) => ({ review: { id: 'rev_x', attempt: card.attempt!.id, open: false, tier: null, route: null, available: false, reason: 'it already has a Review', resume: CAN_RESUME, interrupted: false } }), { main: 'Open PR', more: ['Resume', 'Mark'] }, false);
});

test("the Ticket detail resumes an Attempt or its Review from the history, and shows why a Resume was refused", async () => {
  const path = '/api/ticket?repo=acme%2Fwidgets&issue=50';
  const stubbed = STUB_API[path];
  const card = board(null).tickets.find((item) => item.issue === 50)!;
  const row61 = (STUB_API['/api/ticket?repo=acme%2Fwidgets&issue=61'] as { attempts: Array<{ cost: object }> }).attempts[0]!;
  const row = { ...row61, id: 'att_row', resume: CAN_RESUME, reviewRun: { ...REVIEW_50, cost: row61.cost, id: 'rev_row', resume: CAN_RESUME, interrupted: true } };
  STUB_API[path] = { ...detail(50, card.title, card.stage, card), attempts: [row] };
  posted.length = 0;
  try {
    const page = await renderTicket('/projects/acme/widgets/tickets/50', 50, card.title);
    assert.ok(page.container.querySelector('[data-interrupted]'));
    await chooseAttemptAction(page, page.container, 'att_row', 'Resume');
    await waitForText('Resuming att_row');
    refuseResumes('cannot resume rev_row: its Harness may still be running');
    await chooseAttemptAction(page, page.container, 'att_row', 'Resume Review');
    await waitForText('its Harness may still be running');
    assert.deepEqual(posted, [
      { path: '/api/resume', body: { family: 'attempt', id: 'att_row' } },
      { path: '/api/resume', body: { family: 'review', id: 'rev_row' } },
    ]);
    await page.unmount();
  } finally {
    refuseResumes(null);
    STUB_API[path] = stubbed;
  }
});
