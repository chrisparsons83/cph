import assert from 'node:assert/strict';
import { test } from 'node:test';

import { choose, labelled, renderAt, rowTexts, usePage, waitForText } from './helpers/page.ts';

usePage();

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
