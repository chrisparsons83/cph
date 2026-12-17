import assert from 'node:assert/strict';
import { test } from 'node:test';

import { found, posted, renderAt, usePage, waitForText } from './helpers/page.ts';

usePage();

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
