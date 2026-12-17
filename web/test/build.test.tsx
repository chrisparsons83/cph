import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { GithubStatus } from '../../src/gh.ts';
import type { QuotaReadout } from '../../src/quota.ts';
import type { VersionStatus } from '../../src/ui-update.ts';

import { fetched, found, renderAt, renderProject, until, usePage, waitForText } from './helpers/page.ts';

/** What /api/version answers; left null, it isn't stubbed, as for a page with no supervisor. */
let versionStatus: VersionStatus | null = null;

/** What /api/quota answers: null, as with no quota samples, unless a test sets it. */
let quotaReadout: QuotaReadout | null = null;

/** What /api/github answers: cph's calls this hour and GitHub's budget, unless a test says GitHub is being left alone. */
let githubStatus: GithubStatus = { calls: 12, remaining: 3400, limit: 5000, resetAt: null, blockedUntil: null };

/** What /api/changes answers; a test moves it to stand for a change in the store. */
let revision = 'rev-1';

const BUILT_INDEX = fileURLToPath(new URL('../../dist/web/index.html', import.meta.url));

usePage({
  versionStatus: () => versionStatus,
  quotaReadout: () => quotaReadout,
  githubStatus: () => githubStatus,
  revision: () => revision,
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The header's quota readout once it has rendered, and each window's row text. */
async function quotaRows(container: HTMLElement): Promise<{ readout: Element; rows: Record<string, Element> }> {
  await until(() => container.querySelector('header [aria-label="Claude quota"]') !== null, 'the quota readout shows');
  const readout = container.querySelector('header [aria-label="Claude quota"]')!;
  const rows = Object.fromEntries([...readout.querySelectorAll('[data-window]')].map((row) => [row.getAttribute('data-window'), row]));
  return { readout, rows };
}

const words = (element: Element | null | undefined): string => (element?.textContent ?? '').replace(/\s+/g, ' ').trim();

async function renderSevenDay(level: 'onPace' | 'ahead', headroomPct: number) {
  const now = Date.now();
  const resetsAt = new Date(now + 72 * HOUR).toISOString();
  quotaReadout = {
    sampledAt: new Date(now).toISOString(),
    outdated: false,
    fiveHour: null,
    sevenDay: { level, headroomPct, estimate: false, pacePct: 42.857, willGoUnused: false, resetsAt },
  };
  const page = await renderAt('/recent', 'Ended Attempts');
  const { rows } = await quotaRows(page.container);
  return { page, rows };
}

function readsOf(prefix: string): number {
  return fetched.filter((path) => path.startsWith(prefix)).length;
}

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

test('an open page shows a failed update in one line and reloads once cph ui restarts on a new build', async () => {
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { UpdateBanner } = await import('../src/update-banner.tsx');
  const old = 'a'.repeat(40);
  const broken = 'b'.repeat(40);
  versionStatus = { version: old, failedUpdate: null };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let reloads = 0;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <UpdateBanner reload={() => (reloads += 1)} />
      </QueryClientProvider>,
    );
  });
  await until(() => queryClient.getQueryData(['version']) !== undefined, 'the version was read');
  assert.equal(container.textContent, '');

  versionStatus = { version: old, failedUpdate: { to: broken, running: old, message: 'tsc failed' } };
  await act(async () => queryClient.invalidateQueries({ queryKey: ['version'] }));
  await until(() => (container.textContent ?? '') !== '', 'the banner shows');
  assert.equal(container.textContent, 'Update to bbbbbbb failed to build — still running aaaaaaa');
  assert.equal(reloads, 0);

  versionStatus = { version: 'c'.repeat(40), failedUpdate: null };
  await act(async () => queryClient.invalidateQueries({ queryKey: ['version'] }));
  await until(() => reloads === 1, 'the page reloads');

  await act(async () => root.unmount());
  container.remove();
  versionStatus = null;
});

test("every page's header shows each window's Headroom meter, % left and reset, with the exact reset in a tooltip", async (t) => {
  t.after(() => (quotaReadout = null));
  const now = Date.now();
  const fiveReset = new Date(now + 2 * HOUR + 14 * MINUTE + 30_000).toISOString();
  const sevenReset = new Date(now + 76 * HOUR + 30_000).toISOString();
  quotaReadout = {
    sampledAt: new Date(now - 40 * MINUTE).toISOString(),
    outdated: true,
    fiveHour: { level: 'critical', headroomPct: 8.4, estimate: true, pacePct: 44.8, willGoUnused: false, resetsAt: fiveReset },
    sevenDay: { level: 'ahead', headroomPct: 72, estimate: false, pacePct: 45.2, willGoUnused: true, resetsAt: sevenReset },
  };
  for (const [path, ready] of [['/recent', 'Ended Attempts'], ['/projects/acme/widgets', '#4 Add the knob']] as const) {
    const page = await renderAt(path, ready);
    const { readout, rows } = await quotaRows(page.container);
    assert.equal(readout.previousElementSibling?.getAttribute('aria-label'), 'Primary', 'the readout follows the primary nav');

    assert.equal(words(rows['5h']), '5h ~8.4% left resets in 2h 14m');
    assert.equal(words(rows['7d']), '7d 72% left resets in 3d 4h');
    const meters = [...readout.querySelectorAll('[role="meter"]')];
    assert.deepEqual(
      meters.map((meter) => [meter.getAttribute('aria-label'), meter.getAttribute('aria-valuenow'), meter.getAttribute('aria-valuemin'), meter.getAttribute('aria-valuemax')]),
      [
        ['5h Headroom', '8.4', '0', '100'],
        ['7d Headroom', '72', '0', '100'],
      ],
    );
    assert.equal(readout.querySelector('[data-window="5h"] [data-reset]')?.getAttribute('title'), new Date(fiveReset).toLocaleString());
    assert.match(rows['7d']!.querySelector('[data-headroom]')?.getAttribute('title') ?? '', /consider a Claude Tier/);
    assert.match(words(readout), /as of 40m ago/);
    await page.unmount();
  }
});

test("a meter marks Pace with a tick that says so on hover and to a screen reader", async (t) => {
  t.after(() => (quotaReadout = null));
  const { page, rows } = await renderSevenDay('onPace', 40);
  const tick = found(rows['7d'] as HTMLElement, '[data-pace]');
  assert.equal((tick as HTMLElement).style.left, '42.857%');
  assert.equal(tick.getAttribute('title'), 'pace: 43% left');
  assert.equal(found(rows['7d'] as HTMLElement, '[role="meter"]').getAttribute('aria-valuetext'), '40% left, pace: 43% left');
  assert.equal(rows['7d']!.querySelector('[data-headroom]')?.getAttribute('title'), null, 'only ahead has a tooltip');
  await page.unmount();
});

test('a window ahead of Pace without quota about to go to waste says by how many points', async (t) => {
  t.after(() => (quotaReadout = null));
  const { page, rows } = await renderSevenDay('ahead', 70);
  assert.equal(rows['7d']!.querySelector('[data-headroom]')?.getAttribute('title'), 'room to spare: 27 points over pace');
  await page.unmount();
});

test('a window whose reset passed since the last sample says so with a muted bar, not a percentage; a fresh sample has no "as of"', async (t) => {
  t.after(() => (quotaReadout = null));
  const now = Date.now();
  quotaReadout = {
    sampledAt: new Date(now - 2 * HOUR).toISOString(),
    outdated: false,
    fiveHour: { level: 'critical', headroomPct: 6, estimate: false, pacePct: 100, willGoUnused: false, resetsAt: new Date(now + 5 * HOUR + 30_000).toISOString() },
    sevenDay: { level: 'stale', resetsAt: new Date(now - HOUR).toISOString() },
  };
  const page = await renderAt('/recent', 'Ended Attempts');
  const { readout, rows } = await quotaRows(page.container);
  assert.equal(words(rows['7d']), '7d reset 1h ago, no reading since');
  assert.equal(rows['7d']!.querySelector('[role="meter"]'), null);
  assert.equal(rows['7d']!.querySelector('[data-pace]'), null, 'a stale row has no Pace tick');
  assert.equal(words(rows['5h']), '5h 6% left resets in 5h 0m');
  assert.doesNotMatch(words(readout), /as of/);
  await page.unmount();
});

test('with no quota samples the header shows no readout, and the readout is read again every minute', async () => {
  const { quotaQuery } = await import('../src/api.ts');
  assert.equal(quotaQuery.refetchInterval, 60_000);

  const before = fetched.filter((path) => path === '/api/quota').length;
  const page = await renderAt('/recent', 'Ended Attempts');
  await until(() => fetched.filter((path) => path === '/api/quota').length > before, 'the quota was read');
  await page.act(() => undefined);
  assert.ok(page.container.querySelector('header nav[aria-label="Primary"]'), 'the header rendered');
  assert.equal(page.container.querySelector('[aria-label="Claude quota"]'), null);
  await page.unmount();
});

test("the header shows cph's gh calls this hour beside GitHub's remaining budget, and a banner only while blocked", async (t) => {
  t.after(() => {
    githubStatus = { calls: 12, remaining: 3400, limit: 5000, resetAt: null, blockedUntil: null };
  });
  const page = await renderAt('/recent', 'Ended Attempts');
  await until(() => page.container.querySelector('[aria-label="GitHub"]') !== null, 'the GitHub readout rendered');
  assert.deepEqual(
    [...(page.container.querySelector('[aria-label="GitHub"]')?.children ?? [])].map(words),
    ['cph 12 calls', 'GitHub 3,400 / 5,000'],
  );
  assert.equal(page.container.querySelector('[role="status"].danger'), null, 'no banner while GitHub answers');
  await page.unmount();

  const until1 = new Date(2026, 11, 11, 15, 7).toISOString();
  githubStatus = { calls: 80, remaining: 0, limit: 5000, resetAt: until1, blockedUntil: until1 };
  const blocked = await renderAt('/recent', 'Ended Attempts');
  await until(() => words(blocked.container).includes('GitHub limit, back at 15:07'), 'the banner names when GitHub is back');
  await blocked.unmount();
});

test('an action invalidates the issue content of the Ticket it touched, and no other Ticket\'s', async () => {
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
  const { act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { useInvalidateAfterAction } = await import('../src/invalidate.ts');
  const { issueContentQuery } = await import('../src/api.ts');
  const queryClient = new QueryClient();
  for (const issue of [50, 6]) {
    queryClient.setQueryData(issueContentQuery('acme/widgets', issue).queryKey, { number: issue });
  }
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  let invalidate: ReturnType<typeof useInvalidateAfterAction> | undefined;
  const Probe = () => {
    invalidate = useInvalidateAfterAction();
    return null;
  };
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Probe)));
  });
  const stale = (issue: number): boolean | undefined =>
    queryClient.getQueryState(issueContentQuery('acme/widgets', issue).queryKey)?.isInvalidated;

  await act(async () => invalidate?.({ repo: 'acme/widgets', issue: 50 }));
  assert.equal(stale(50), true);
  assert.equal(stale(6), false);
  await act(async () => root.unmount());
});

test('the revision is polled about every 30s while visible, and on focus and reconnect', async () => {
  const { changesQuery } = await import('../src/api.ts');
  assert.equal(changesQuery.refetchInterval, 30_000);
  assert.equal(changesQuery.refetchIntervalInBackground, false);
  assert.equal(changesQuery.refetchOnWindowFocus, 'always');
  assert.equal(changesQuery.refetchOnReconnect, 'always');
  assert.equal(changesQuery.retry, false, 'a failed check waits for the next tick');
});

test('when the revision moves the page rereads the board, the Ticket and In flight; when it stays, nothing', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  const { createMemoryHistory } = await import('@tanstack/react-router');
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { App, createAppRouter } = await import('../src/app.tsx');

  revision = 'rev-1';
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  document.body.append(container);
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/projects/acme/widgets/tickets/40'] }));
  const root = createRoot(container);
  await act(async () => {
    root.render(<App router={router} queryClient={queryClient} />);
  });
  await until(() => container.querySelector('[data-ticket="40"]') !== null, 'the Ticket rendered');
  await until(() => readsOf('/api/changes') > 0, 'the revision was asked for');

  // A board read the page made earlier, still in the cache.
  const { boardQuery } = await import('../src/api.ts');
  await queryClient.fetchQuery(boardQuery('acme/widgets'));
  const counts = () => [readsOf('/api/board?'), readsOf('/api/ticket?'), readsOf('/api/in-flight')];
  const before = counts();
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: ['changes'] });
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(counts(), before, 'the same revision rereads nothing');

  revision = 'rev-2';
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: ['changes'] });
  });
  await until(() => readsOf('/api/ticket?') > before[1]! && readsOf('/api/in-flight') > before[2]!, 'the Ticket and In flight were read again');
  assert.equal(queryClient.getQueryState(boardQuery('acme/widgets').queryKey)?.isInvalidated, true, 'the board is marked for a reread');

  // A failed check costs nothing but that check.
  const saved = revision;
  revision = undefined as unknown as string;
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: ['changes'] }).catch(() => {});
  });
  revision = saved;
  assert.ok(container.querySelector('[data-ticket="40"]'), 'the page still shows the Ticket');

  await act(async () => root.unmount());
  container.remove();
});
