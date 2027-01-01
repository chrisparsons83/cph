import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DETAIL_50, DETAIL_61, REVIEW_50, STAGE_BUTTONS, STUB_API, board, detail, readiness } from './helpers/fixtures.ts';
import { attemptButton, button, buttons, choose, chooseAction, chooseAttemptAction, control, fetched, found, labelled, offered, pickStage, posted, press, renderProject, renderTicket, reread, until, usePage, waitForText } from './helpers/page.ts';
import type { GradingState } from './helpers/page.ts';

/** What /api/grading answers; POST /api/grade starts a run and a test ends it. */
let grading: GradingState = { running: null, failed: null };

usePage({ grading: { get: () => grading, set: (value) => { grading = value; } } });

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

test("the Ticket detail shows a Review's Defects beside the fixed count, known, zero or unknown", async () => {
  const path = '/api/ticket?repo=acme%2Fwidgets&issue=50';
  const stubbed = STUB_API[path];
  const answer = stubbed as { attempts: Array<{ id: string; reviewRun: Record<string, unknown> | null }> };
  try {
    for (const [defects, expected] of [
      [1, 'fixed 2 (1 Defect) ·'],
      [2, 'fixed 2 (2 Defects) ·'],
      [0, 'fixed 2 (0 Defects) ·'],
      [null, 'fixed 2 (– Defects) ·'],
    ] as const) {
      STUB_API[path] = {
        ...answer,
        attempts: answer.attempts.map((attempt) =>
          attempt.id === 'att_50a' ? { ...attempt, reviewRun: { ...attempt.reviewRun, result: { ...REVIEW_50.result, defects } } } : attempt,
        ),
      };
      const page = await renderTicket('/projects/acme/widgets/tickets/50', 50, 'Waiting for a Review');
      const review = found(page.container, '[data-attempt="att_50a"] [data-review="rev_50a"]');
      assert.ok(review.textContent?.includes(expected), `${String(defects)} Defects shows "${expected}": ${review.textContent ?? ''}`);
      await page.unmount();
    }
  } finally {
    STUB_API[path] = stubbed;
  }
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
    'fixed 2 (1 Defect) · 3 judgement calls · applied 1',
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

test('Open PR is a link to the PR, opened in a new tab', async () => {
  const page = await renderProject();
  const link = await button(page, page.container, 60, 'Open PR');
  assert.equal(link.tagName, 'A');
  assert.equal(link.getAttribute('href'), 'https://github.com/acme/widgets/pull/64');
  assert.equal(link.getAttribute('target'), '_blank');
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

test('the Ticket detail page shows the PR readiness verdict with every reason', async () => {
  const path = '/api/ticket?repo=acme%2Fwidgets&issue=50';
  const cases: Array<[ReturnType<typeof readiness>, string]> = [
    [readiness('ready', 'Ready to merge'), 'Ready to merge'],
    [readiness('waiting', 'CI running', 'Review in flight'), 'Waiting: CI running, Review in flight'],
    [readiness('blocked', 'CI failed', 'Conflicts', 'Draft'), 'Blocked: CI failed, Conflicts, Draft'],
    [readiness('unknown', 'PR status unknown'), 'PR status unknown'],
    [readiness('merged', 'Merged on GitHub'), 'Merged on GitHub. Refresh the board to collect it.'],
  ];
  try {
    for (const [prReadiness, text] of cases) {
      STUB_API[path] = { ...DETAIL_50, prReadiness };
      const page = await renderTicket('/projects/acme/widgets/tickets/50', 50, 'Waiting for a Review');
      assert.equal(found(page.container, 'header [data-pr-readiness]').textContent, text);
      await page.unmount();
    }
  } finally {
    STUB_API[path] = DETAIL_50;
  }
});
