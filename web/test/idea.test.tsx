import assert from 'node:assert/strict';
import { test } from 'node:test';

import { choose, control, fetched, labelled, posted, renderAt, until, usePage, waitForText } from './helpers/page.ts';
import type { Page } from './helpers/page.ts';

/** What POST /api/idea answers. */
let ideaReply: { status: number; body: unknown } = { status: 200, body: {} };

usePage({ ideaReply: () => ideaReply });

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
