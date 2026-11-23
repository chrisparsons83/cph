import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { GlobalRegistrator } from '@happy-dom/global-registrator';

const BUILT_INDEX = fileURLToPath(new URL('../../dist/web/index.html', import.meta.url));

const STUB_API: Record<string, unknown> = {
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
      },
    ],
  },
  '/api/issues?repo=acme%2Fwidgets': {
    repo: 'acme/widgets',
    triage: [{ number: 1, title: 'Odd crash', url: 'https://github.com/acme/widgets/issues/1', labels: [] }],
    ready: [
      {
        number: 4,
        title: 'Add the knob',
        url: 'https://github.com/acme/widgets/issues/4',
        labels: ['ready-for-agent'],
        score: { size: 'S', verifiable: true, unscored: false },
        startingTier: { name: 'flash-high', route: { harness: 'dsh-tui', model: 'deepseek-flash', effort: 'high' } },
        blockers: { allClosed: false, open: [{ number: 3, title: 'Wiring' }] },
      },
    ],
    maps: [{ number: 5, title: 'Widget roadmap', url: 'https://github.com/acme/widgets/issues/5', labels: ['wayfinder:map'] }],
  },
};

before(() => {
  GlobalRegistrator.register({ url: 'http://127.0.0.1:4747/' });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : input.url;
    const body = STUB_API[path];
    return new Response(JSON.stringify(body ?? { error: `no stub for ${path}` }), {
      status: body === undefined ? 404 : 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
});

after(async () => {
  await GlobalRegistrator.unregister();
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

test('the front end builds into dist/web for cph ui to serve', () => {
  assert.ok(existsSync(BUILT_INDEX), 'vite build wrote dist/web/index.html');
  assert.match(readFileSync(BUILT_INDEX, 'utf8'), /<script type="module"[^>]+src="\/assets\/[^"]+\.js"/);
});

test('the page renders the project picker, grouped issues and in-flight list from the API', async () => {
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
  for (const expected of ['Ready to build', 'flash-high', 'blocked by #3', 'Needs triage', '#1 Odd crash', 'Wayfinder maps', '#5 Widget roadmap', 'In flight', 'acme/widgets#7']) {
    assert.ok(text.includes(expected), `page shows "${expected}"; page text: ${text}`);
  }
  const options = [...document.querySelectorAll('select[aria-label="Project"] option')].map((option) => option.textContent);
  assert.deepEqual(options.slice(1), ['widgets', 'gadgets']);
  assert.equal(document.querySelector<HTMLSelectElement>('select[aria-label="Project"]')?.value, 'acme/widgets');

  await act(async () => root.unmount());
});
