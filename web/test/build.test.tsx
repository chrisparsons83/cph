import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { usePage, waitForText } from './helpers/page.ts';

const BUILT_INDEX = fileURLToPath(new URL('../../dist/web/index.html', import.meta.url));

usePage();

test('the front end builds into dist/web for cph ui to serve', () => {
  assert.ok(existsSync(BUILT_INDEX), 'vite build wrote dist/web/index.html');
  assert.match(readFileSync(BUILT_INDEX, 'utf8'), /<script type="module"[^>]+src="\/assets\/[^"]+\.js"/);
});

test('the built page loads one CSS entry instead of an inline style block', () => {
  const html = readFileSync(BUILT_INDEX, 'utf8');
  assert.doesNotMatch(html, /<style[\s>]/, 'index.html has no inline style block');
  assert.match(html, /<link rel="stylesheet"[^>]+href="\/assets\/[^"]+\.css"/, 'the build emits a stylesheet link');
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
