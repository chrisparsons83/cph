import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { GlobalRegistrator } from '@happy-dom/global-registrator';

const BUILT_INDEX = fileURLToPath(new URL('../../dist/web/index.html', import.meta.url));

const SONNET = { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' };
const FLASH = { harness: 'dsh-tui', model: 'deepseek-flash', effort: 'high' };
const LADDER = [
  { name: 'flash-high', route: FLASH },
  { name: 'haiku-high', route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' } },
  { name: 'sonnet-high', route: SONNET },
  { name: 'opus-medium', route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' } },
  { name: 'opus-high', route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'high' } },
];
const EFFORTS = { 'claude-code': ['low', 'medium', 'high', 'xhigh', 'max'], 'dsh-tui': ['off', 'low', 'high', 'max'] };

const HEADROOM = {
  sevenDay: { usedPct: 20, headroomPct: 80, resetsAt: '2026-11-24T10:00:00.000Z', hoursToReset: 10 },
  hint: true,
  summary: '7d Headroom 80% left, resets in 10h - consider a Claude Tier',
};

function stubPick(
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

/** Bodies the page POSTed, in order. */
const posted: Array<{ path: string; body: unknown }> = [];

const STUB_API: Record<string, unknown> = {
  '/api/pick?repo=acme%2Fwidgets&issue=6': stubPick(null, null, { name: 'sonnet-high', route: SONNET }),
  '/api/pick?repo=acme%2Fwidgets&issue=6&size=s': stubPick('S', null, { name: 'sonnet-high', route: SONNET }),
  '/api/pick?repo=acme%2Fwidgets&issue=6&size=s&verifiable=yes': stubPick('S', true, { name: 'flash-high', route: FLASH }, HEADROOM),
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
        endReason: null,
        review: { available: false, reason: 'the Attempt is still in flight' },
        escalation: { refused: null, tiers: ['sonnet-high', 'opus-medium', 'opus-high'] },
        needsMark: false,
        routeAgain: null,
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
        endReason: null,
        review: { available: false, reason: 'the Attempt is still in flight' },
        escalation: { refused: 'opus-high is the top Tier; there is no higher Tier to escalate to', tiers: [] },
        needsMark: false,
        routeAgain: null,
        blame: null,
        note: null,
      },
    ],
  },
  '/api/recent': {
    attempts: [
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
        endReason: 'done',
        review: { available: true, reason: null },
        escalation: null,
        needsMark: false,
        routeAgain: null,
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
        endReason: 'escalated',
        review: { available: false, reason: 'the Attempt was escalated' },
        escalation: null,
        needsMark: false,
        routeAgain: null,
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
        endReason: null,
        review: { available: false, reason: 'the Attempt ended with no end reason; mark it done first' },
        escalation: null,
        needsMark: true,
        routeAgain: null,
        blame: null,
        note: null,
      },
    ],
  },
  '/api/review-pick?attempt=att_2': {
    attempt: 'att_2',
    score: { size: 'L', verifiable: false, source: 'label', unscored: false },
    pick: { name: 'opus-medium', route: { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' } },
    ladder: LADDER,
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
        kinds: ['implement', 'diagnose'],
        startingTier: { name: 'flash-high', route: { harness: 'dsh-tui', model: 'deepseek-flash', effort: 'high' } },
        blockers: { allClosed: false, open: [{ number: 3, title: 'Wiring' }] },
      },
      {
        number: 6,
        title: 'Knob falls off',
        url: 'https://github.com/acme/widgets/issues/6',
        labels: ['ready-for-agent', 'bug'],
        score: { size: null, verifiable: null, unscored: true },
        kinds: ['diagnose', 'implement'],
        startingTier: { name: 'sonnet-high', route: SONNET },
        blockers: { allClosed: true, open: [] },
      },
    ],
    maps: [
      {
        number: 5,
        title: 'Widget roadmap',
        url: 'https://github.com/acme/widgets/issues/5',
        labels: ['wayfinder:map'],
        tickets: [{ number: 9, title: 'Which knob shape?', url: 'https://github.com/acme/widgets/issues/9', labels: ['wayfinder:grilling'] }],
      },
    ],
  },
};

before(() => {
  GlobalRegistrator.register({ url: 'http://127.0.0.1:4747/' });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : input.url;
    if (init?.method === 'POST') {
      const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
      posted.push({ path, body: sent });
      if (path === '/api/planning') {
        const kind = sent['button'] === 'triage' ? 'triage' : 'grill';
        const planning = { kind, repo: sent['repo'], issue: sent['issue'] ?? null, route: SONNET, prompt: kind === 'triage' ? '/triage' : '/grill-with-docs' };
        return new Response(JSON.stringify(planning), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/end' || path === '/api/mark') {
        return new Response(JSON.stringify({ attempt: sent['attempt'], reason: sent['reason'] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/escalate') {
        const reply = { attempt: sent['attempt'], fromTier: 'haiku-high', toTier: sent['to'] ?? 'sonnet-high', key: 'acme/widgets#7' };
        return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/review') {
        const review = { attempt: sent['attempt'], tier: sent['tier'] ?? 'opus-medium', route: SONNET, override: sent['tier'] != null, prompt: '/review 8' };
        return new Response(JSON.stringify(review), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const reply = { key: `acme/widgets#${String(sent['issue'])}`, kind: sent['kind'], tier: 'flash-high', route: FLASH, tags: [], prompt: `/diagnosing-bugs ${String(sent['issue'])}` };
      return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
    }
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

async function renderProject() {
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
  await waitForText('#6 Knob falls off');
  return {
    container,
    async act(action: () => void) {
      await act(async () => action());
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function rowButtons(container: HTMLElement, issue: number): string[] {
  const row = container.querySelector(`tr[data-issue="${issue}"]`);
  return [...(row?.querySelectorAll('button') ?? [])].map((button) => button.textContent ?? '');
}

function button(container: HTMLElement, issue: number, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>(`tr[data-issue="${issue}"] button`)].find((candidate) => candidate.textContent === label);
  assert.ok(found, `issue ${issue} has a ${label} button`);
  return found;
}

function control<T extends HTMLElement>(container: HTMLElement, label: string): T {
  const found = container.querySelector<T>(`[aria-label="${label}"]`);
  assert.ok(found, `the launch panel has a ${label} control`);
  return found;
}

function choose(element: HTMLSelectElement | HTMLInputElement, value: string): void {
  const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value);
  element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}

test('ready issues offer Implement and Diagnose, Diagnose first on a bug', async () => {
  const page = await renderProject();
  assert.deepEqual(rowButtons(page.container, 4), ['Implement', 'Diagnose']);
  assert.deepEqual(rowButtons(page.container, 6), ['Diagnose', 'Implement']);
  await page.unmount();
});

test('the launch view asks for missing scores, follows the pick and launches', async () => {
  posted.length = 0;
  const page = await renderProject();

  await page.act(() => button(page.container, 6, 'Diagnose').click());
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
    { path: '/api/launch', body: { repo: 'acme/widgets', issue: 6, kind: 'diagnose', size: 'S', verifiable: true, tier: null, route: null } },
  ]);
  await page.unmount();
});

test('the launch view sends an Override Tier or an Off-Ladder Route', async () => {
  posted.length = 0;
  const page = await renderProject();

  await page.act(() => button(page.container, 6, 'Implement').click());
  await waitForText('Starts on sonnet-high');
  await page.act(() => choose(control(page.container, 'Route'), 'opus-medium'));
  await page.act(() => control<HTMLButtonElement>(page.container, 'Launch').click());
  await waitForText('Opening in Orca');

  await page.act(() => button(page.container, 6, 'Implement').click());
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

function attemptButton(container: HTMLElement, attempt: string, label = 'Review'): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>(`[data-attempt="${attempt}"] button`)].find(
    (candidate) => candidate.textContent === label,
  );
  assert.ok(found, `Attempt ${attempt} has a ${label} button`);
  return found;
}

test('only a reviewable Attempt has an enabled Review button; the others say why not', async () => {
  const page = await renderProject();
  await waitForText('acme/widgets#8');
  assert.equal(attemptButton(page.container, 'att_2').disabled, false);
  for (const [attempt, reason] of [
    ['att_1', 'the Attempt is still in flight'],
    ['att_3', 'the Attempt was escalated'],
  ] as const) {
    assert.equal(attemptButton(page.container, attempt).disabled, true, attempt);
    assert.ok(page.container.querySelector(`[data-attempt="${attempt}"]`)?.textContent?.includes(reason), `${attempt} shows "${reason}"`);
  }
  await page.unmount();
});

test('the Review view shows the Router\'s Review pick and launches with an Override', async () => {
  posted.length = 0;
  const page = await renderProject();
  await waitForText('acme/widgets#8');

  await page.act(() => attemptButton(page.container, 'att_2').click());
  await waitForText('Router picks opus-medium');
  assert.equal(control<HTMLSelectElement>(page.container, 'Review Tier').value, 'opus-medium');
  await page.act(() => control<HTMLButtonElement>(page.container, 'Launch Review').click());
  await waitForText('Opening in Orca');

  await page.act(() => attemptButton(page.container, 'att_2').click());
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

function labelled(container: HTMLElement, label: string): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  assert.ok(found, `the page has a "${label}" button`);
  return found;
}

test('the Planning buttons start New idea, Triage queue, Triage on an issue and Grill on a wayfinder ticket', async () => {
  posted.length = 0;
  const page = await renderProject();
  await waitForText('#9 Which knob shape?');

  for (const label of ['New idea', 'Triage queue', 'Triage #1', 'Grill #9']) {
    await page.act(() => labelled(page.container, label).click());
    await waitForText('Opening in Orca');
  }

  assert.deepEqual(posted, [
    { path: '/api/planning', body: { button: 'new-idea', repo: 'acme/widgets' } },
    { path: '/api/planning', body: { button: 'triage', repo: 'acme/widgets' } },
    { path: '/api/planning', body: { button: 'triage', repo: 'acme/widgets', issue: 1 } },
    { path: '/api/planning', body: { button: 'grill', repo: 'acme/widgets', map: 5, issue: 9 } },
  ]);
  await page.unmount();
});

test('an in-flight Attempt ends as done or abandoned from the page with the optional answers', async () => {
  posted.length = 0;
  const page = await renderProject();
  await waitForText('acme/widgets#7');

  await page.act(() => attemptButton(page.container, 'att_1', 'Done').click());
  await page.act(() => choose(control(page.container, 'Route again'), 'yes'));
  await page.act(() => control<HTMLButtonElement>(page.container, 'End as done').click());

  await page.act(() => attemptButton(page.container, 'att_1', 'Abandon').click());
  await page.act(() => choose(control(page.container, 'Blame'), 'spec'));
  await page.act(() => control<HTMLButtonElement>(page.container, 'End as abandoned').click());

  const deadline = Date.now() + 5_000;
  while (posted.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(posted, [
    { path: '/api/end', body: { attempt: 'att_1', reason: 'done', routeAgain: true, blame: null } },
    { path: '/api/end', body: { attempt: 'att_1', reason: 'abandoned', routeAgain: null, blame: 'spec' } },
  ]);
  await page.unmount();
});

test('escalate offers the next rung or a higher Tier with a note, and shows the refusal at the top Tier', async () => {
  posted.length = 0;
  const page = await renderProject();
  await waitForText('acme/widgets#10');

  await page.act(() => attemptButton(page.container, 'att_1', 'Escalate').click());
  assert.equal(control<HTMLSelectElement>(page.container, 'Escalate to').value, 'sonnet-high');
  await page.act(() => choose(control(page.container, 'Escalate to'), 'opus-medium'));
  await page.act(() => choose(control(page.container, 'Note for the next Attempt'), 'edge case'));
  await page.act(() => control<HTMLButtonElement>(page.container, 'Escalate now').click());
  await waitForText('Escalated to opus-medium. Opening in Orca');
  assert.deepEqual(posted, [{ path: '/api/escalate', body: { attempt: 'att_1', to: 'opus-medium', note: 'edge case' } }]);

  await page.act(() => attemptButton(page.container, 'att_top', 'Escalate').click());
  await waitForText('opus-high is the top Tier');
  assert.equal(page.container.querySelector('[data-attempt="att_top"] [aria-label="Escalate now"]'), null);
  await page.unmount();
});

test('an Attempt ended by closing the tab is highlighted with the mark form open, and the form sends only what changed', async () => {
  posted.length = 0;
  const page = await renderProject();
  await waitForText('acme/widgets#11');

  const closed = page.container.querySelector('[data-attempt="att_closed"]');
  assert.ok(closed?.classList.contains('needs-mark'), 'the closed-tab Attempt is highlighted');
  assert.ok(closed?.querySelector('[aria-label="End reason"]'), 'its mark form is ready');
  assert.equal(page.container.querySelector('[data-attempt="att_2"] [aria-label="End reason"]'), null);

  await page.act(() => choose(closed!.querySelector<HTMLSelectElement>('[aria-label="End reason"]')!, 'done'));
  await page.act(() => choose(closed!.querySelector<HTMLInputElement>('[aria-label="Note"]')!, 'closed by accident'));
  await page.act(() => closed!.querySelector<HTMLButtonElement>('[aria-label="Save mark"]')!.click());

  await page.act(() => attemptButton(page.container, 'att_2', 'Mark').click());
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
