import assert from 'node:assert';
import { syncBuiltinESMExports } from 'node:module';
import { after, before } from 'node:test';
import { inspect } from 'node:util';

import { GlobalRegistrator } from '@happy-dom/global-registrator';

import type { GithubStatus } from '../../../src/gh.ts';
import type { QuotaReadout } from '../../../src/quota.ts';
import type { VersionStatus } from '../../../src/ui-update.ts';

import { FLASH, PRS_PAGE, SONNET, STUB_API, board } from './fixtures.ts';

/** How much of a DOM node a test failure prints. */
const PRINTED_LENGTH = 200;

/**
 * Registers happy-dom's globals for a web test, with DOM nodes that print short.
 *
 * A failing assert on a DOM node is otherwise ruinous: Node prints the whole happy-dom tree
 * (every node links back to the window) and diffs it, which grows by gigabytes outside the
 * heap in one synchronous loop that no test timeout can stop (#114).
 */
export function registerDom(): void {
  GlobalRegistrator.register({ url: 'http://127.0.0.1:4747/' });
  Object.defineProperty(globalThis.Node.prototype, inspect.custom, {
    configurable: true,
    value(this: Node): string {
      return describeNode(this);
    },
  });
}

export async function unregisterDom(): Promise<void> {
  await GlobalRegistrator.unregister();
}

function isNode(value: unknown): value is Node {
  return typeof globalThis.Node === 'function' && value instanceof globalThis.Node;
}

function describeNode(node: Node): string {
  const html = node instanceof globalThis.Element ? node.outerHTML : `${node.nodeName} ${node.textContent ?? ''}`;
  return cut(html);
}

function cut(text: string): string {
  return text.length <= PRINTED_LENGTH ? text : `${text.slice(0, PRINTED_LENGTH)}…`;
}

function describe(value: unknown): string {
  return isNode(value) ? describeNode(value) : cut(inspect(value, { depth: 2, breakLength: Infinity }));
}

// `assert` prints its operands with custom inspection turned off, so the hook above cannot reach
// a failing assert's message. These comparisons settle DOM operands themselves instead, with a
// short message, and leave every other call to `assert` as it was.
type Compare = (actual: unknown, expected: unknown) => boolean;

const sameNode: Compare = (actual, expected) =>
  Object.is(actual, expected) || (isNode(actual) && isNode(expected) && actual.isEqualNode(expected));

const COMPARISONS: Record<string, { passes: Compare; strict: Compare | null; phrase: string }> = {
  equal: { passes: (a, b) => a == b, strict: Object.is, phrase: 'equal' },
  notEqual: { passes: (a, b) => a != b, strict: (a, b) => !Object.is(a, b), phrase: 'not equal' },
  strictEqual: { passes: Object.is, strict: null, phrase: 'strictly equal' },
  notStrictEqual: { passes: (a, b) => !Object.is(a, b), strict: null, phrase: 'not strictly equal' },
  deepEqual: { passes: sameNode, strict: null, phrase: 'deep-equal' },
  deepStrictEqual: { passes: sameNode, strict: null, phrase: 'strictly deep-equal' },
  notDeepEqual: { passes: (a, b) => !sameNode(a, b), strict: null, phrase: 'not deep-equal' },
  notDeepStrictEqual: { passes: (a, b) => !sameNode(a, b), strict: null, phrase: 'not strictly deep-equal' },
};

function patch(target: Record<string, unknown>, strictMode: boolean): void {
  for (const [name, comparison] of Object.entries(COMPARISONS)) {
    const original = target[name] as (actual: unknown, expected: unknown, message?: string | Error) => void;
    const passes = strictMode && comparison.strict !== null ? comparison.strict : comparison.passes;
    target[name] = function domAware(actual: unknown, expected: unknown, message?: string | Error): void {
      if (!isNode(actual) && !isNode(expected)) {
        original(actual, expected, message);
        return;
      }
      if (passes(actual, expected)) {
        return;
      }
      if (message instanceof Error) {
        throw message;
      }
      throw new assert.AssertionError({
        message: message ?? `Expected values to be ${comparison.phrase}:\n\n${describe(actual)}\n\nshould be ${comparison.phrase} to\n\n${describe(expected)}\n`,
        actual: describe(actual),
        expected: describe(expected),
        operator: name,
      });
    };
  }
}

patch(assert as unknown as Record<string, unknown>, false);
patch(assert.strict as unknown as Record<string, unknown>, true);
syncBuiltinESMExports();

export interface GradingState {
  running: { attempt: string | null; attempts: number } | null;
  failed: { attempt: string | null; message: string } | null;
}

export interface PageState {
  grading?: { get(): GradingState; set(value: GradingState): void };
  launchError?: () => string | null;
  ideaReply?: () => { status: number; body: unknown };
  versionStatus?: () => VersionStatus | null;
  quotaReadout?: () => QuotaReadout | null;
  githubStatus?: () => GithubStatus;
  revision?: () => string;
}

export const DEFAULT_GITHUB_STATUS: GithubStatus = { calls: 12, remaining: 3400, limit: 5000, resetAt: null, blockedUntil: null };
let defaultGrading: GradingState = { running: null, failed: null };

/** Bodies the page POSTed, in order. */
export const posted: Array<{ path: string; body: unknown }> = [];

/** Paths the page fetched with GET, in order. */
export const fetched: string[] = [];

export function usePage(state: PageState = {}): void {
  const getGrading = state.grading?.get ?? (() => defaultGrading);
  const setGrading = state.grading?.set ?? ((value: GradingState) => {
    defaultGrading = value;
  });
  const getLaunchError = state.launchError ?? (() => null);
  const getIdeaReply = state.ideaReply ?? (() => ({ status: 200, body: {} }));
  const getVersionStatus = state.versionStatus ?? (() => null);
  const getQuotaReadout = state.quotaReadout ?? (() => null);
  const getGithubStatus = state.githubStatus ?? (() => DEFAULT_GITHUB_STATUS);
  const getRevision = state.revision ?? (() => 'rev-1');
  /** Answers that tests change as they run, read when the page asks. */
  const liveStubs: Record<string, () => unknown> = {
    '/api/changes': () => ({ revision: getRevision() }),
    '/api/grading': () => getGrading(),
    '/api/version': () => getVersionStatus() ?? undefined,
    '/api/quota': () => ({ readout: getQuotaReadout() }),
    '/api/github': () => getGithubStatus(),
  };

  before(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    registerDom();
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : input.url;
      if (init?.method === 'POST') {
        const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
        posted.push({ path, body: sent });
        if (path === '/api/launch') {
          const error = getLaunchError();
          if (error !== null) {
            return new Response(JSON.stringify({ error }), { status: 400, headers: { 'content-type': 'application/json' } });
          }
        }
        if (path === '/api/idea') {
          const reply = getIdeaReply();
          return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
        }
        if (path === '/api/planning') {
          const button = String(sent['button']);
          const kind = button === 'grill-issue' ? 'grill' : button;
          const prompt =
            button === 'triage'
              ? sent['issue'] == null
                ? '/triage'
                : `/triage ${String(sent['issue'])}`
              : button === 'wayfinder'
                ? `/wayfinder ${String(sent['issue'])}`
                : button === 'diagnose'
                  ? `/diagnose-to-ticket ${String(sent['issue'])}`
                  : `/grill-with-docs ${String(sent['issue'])}`;
          const planning = { kind, repo: sent['repo'], issue: sent['issue'] ?? null, route: SONNET, prompt };
          return new Response(JSON.stringify(planning), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (path === '/api/resume') {
          return resumeRefusal === null
            ? new Response(JSON.stringify(sent), { status: 200, headers: { 'content-type': 'application/json' } })
            : new Response(JSON.stringify({ error: resumeRefusal }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        if (path === '/api/score') {
          return new Response(JSON.stringify(sent), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (path === '/api/grade') {
          const attempt = (sent['attempt'] as string | undefined) ?? null;
          const next = { running: { attempt, attempts: attempt === null ? 2 : 1 }, failed: null };
          setGrading(next);
          return new Response(JSON.stringify(next), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (path === '/api/retro' || path === '/api/retro/skip' || path === '/api/ruling') {
          return new Response(JSON.stringify({ attempt: sent['attempt'], route: SONNET, prompt: '/retro' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (path === '/api/end' || path === '/api/mark') {
          return new Response(JSON.stringify({ attempt: sent['attempt'], reason: sent['reason'] }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (path === '/api/escalate') {
          const reply = { attempt: sent['attempt'], fromTier: 'haiku-high', toTier: sent['to'] ?? 'sonnet-high', key: 'acme/widgets#7' };
          return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (path === '/api/board/refresh') {
          const asOf = new Date(Date.now() - 5 * 60_000).toISOString();
          return new Response(JSON.stringify(board(asOf)), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (path === '/api/prs/review') {
          const walkthrough = { repo: sent['repo'], pr: sent['pr'], route: SONNET, prompt: `/review-pr ${String(sent['pr'])}` };
          return new Response(JSON.stringify(walkthrough), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (path === '/api/prs/refresh' || path === '/api/prs/worktree/remove') {
          return new Response(JSON.stringify(path === '/api/prs/refresh' ? PRS_PAGE : { removed: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (path === '/api/review') {
          const review = { attempt: sent['attempt'], tier: sent['tier'] ?? 'opus-medium', route: SONNET, override: sent['tier'] != null, prompt: '/review 8' };
          return new Response(JSON.stringify(review), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        const reply = { key: `acme/widgets#${String(sent['issue'])}`, kind: sent['kind'], tier: 'flash-high', route: FLASH, tags: [], prompt: `/implement ${String(sent['issue'])}` };
        return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      fetched.push(path);
      const live = liveStubs[path];
      const body = live === undefined ? STUB_API[path] : live();
      return new Response(JSON.stringify(body ?? { error: `no stub for ${path}` }), {
        status: body === undefined ? 404 : 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
  });

  after(async () => {
    await unregisterDom();
  });
}

let resumeRefusal: string | null = null;

/** Makes the server refuse every Resume with this reason; null lets them through. */
export function refuseResumes(reason: string | null): void {
  resumeRefusal = reason;
}

export async function waitForText(text: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!document.body.textContent?.includes(text)) {
    if (Date.now() > deadline) {
      throw new Error(`"${text}" never rendered; page text: ${document.body.textContent ?? ''}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out: ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export async function renderProject() {
  const { QueryClient } = await import('@tanstack/react-query');
  const { createMemoryHistory } = await import('@tanstack/react-router');
  const { act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { App, createAppRouter } = await import('../../src/app.tsx');

  const container = document.createElement('div');
  document.body.append(container);
  const router = createAppRouter(createMemoryHistory({ initialEntries: ['/projects/acme/widgets'] }));
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(App, { router, queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }));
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

/** A rendered page, enough for the menu helpers below. */
export interface Page {
  container: HTMLElement;
  act(action: () => void): Promise<void>;
  unmount(): Promise<void>;
}

export function menuItems(container: Element): string[] {
  return [...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent ?? '');
}

export function menuItem(container: Element, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => item.textContent === label || item.getAttribute('aria-label') === label,
  );
  assert.ok(found, `the open menu has a "${label}" item`);
  return found;
}

/** A card's stage button, or the one in a Ticket detail's Actions section; null when there is none. */
export function stageGroup(scope: Element, issue: number): Element | null {
  return scope.querySelector(`[role="group"][aria-label="Actions for #${issue}"]`);
}

/** Opens a stage button's chevron dropdown, if it has one, and leaves it open. */
export async function openMore(page: Page, group: Element, issue: number): Promise<boolean> {
  const chevron = group.querySelector<HTMLButtonElement>(`button[aria-label="More actions for #${issue}"]`);
  if (chevron === null) return false;
  if (chevron.getAttribute('aria-expanded') !== 'true') await page.act(() => chevron.click());
  return true;
}

/** What a stage button offers: its main action, and the chevron's items, or null with no chevron. */
export async function offered(page: Page, scope: Element, issue: number): Promise<{ main: string; more: string[] | null } | null> {
  const group = stageGroup(scope, issue);
  if (group === null) return null;
  const main = found(group, '[data-main-action]').textContent ?? '';
  return { main, more: (await openMore(page, group, issue)) ? menuItems(group) : null };
}

/** One action of a card's stage button, whether it is the main one or behind the chevron. */
export async function button(page: Page, container: HTMLElement, issue: number, label: string): Promise<HTMLButtonElement> {
  const card = found(container, `[data-issue="${issue}"], [data-ticket="${issue}"]`);
  const group = stageGroup(card, issue);
  assert.ok(group, `issue ${issue} has a stage button`);
  const main = found(group, '[data-main-action]') as HTMLButtonElement;
  if (main.textContent === label) return main;
  assert.ok(await openMore(page, group, issue), `issue ${issue}'s button has a chevron`);
  return menuItem(group, label);
}

export async function chooseAction(page: Page, container: HTMLElement, issue: number, label: string): Promise<void> {
  const item = await button(page, container, issue, label);
  await page.act(() => item.click());
}

export function control<T extends HTMLElement>(container: Element, label: string): T {
  const found = container.querySelector<T>(`[aria-label="${label}"]`);
  assert.ok(found, `the launch panel has a ${label} control`);
  return found;
}

export function choose(element: HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = Object.getPrototypeOf(element) as object;
  Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value);
  element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}

/** Opens an Attempt row's action menu and leaves it open. */
export async function attemptMenu(page: Page, container: HTMLElement, attempt: string): Promise<Element> {
  const row = found(container, `[data-attempt="${attempt}"]`);
  const trigger = row.querySelector<HTMLButtonElement>('button[aria-label^="Actions for "]');
  assert.ok(trigger, `Attempt ${attempt} has an action menu`);
  if (trigger.getAttribute('aria-expanded') !== 'true') await page.act(() => trigger.click());
  return row;
}

export async function attemptButton(page: Page, container: HTMLElement, attempt: string, label = 'Review'): Promise<HTMLButtonElement> {
  const row = await attemptMenu(page, container, attempt);
  return menuItem(row, label);
}

export async function chooseAttemptAction(page: Page, container: HTMLElement, attempt: string, label: string): Promise<void> {
  const item = await attemptButton(page, container, attempt, label);
  await page.act(() => item.click());
}

export function labelled(container: HTMLElement, label: string): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  assert.ok(found, `the page has a "${label}" button`);
  return found;
}

export function found(container: Element, selector: string): Element {
  const element = container.querySelector(selector);
  assert.ok(element, `the page has ${selector}`);
  return element;
}

export function chips(container: Element): string[] {
  return [...container.querySelectorAll('[data-slot="badge"]')].map((chip) => chip.textContent ?? '');
}

export function issues(container: Element): number[] {
  return [...container.querySelectorAll('[data-issue]')].map((card) => Number(card.getAttribute('data-issue')));
}

export function resize(width: number): void {
  (window as unknown as { happyDOM: { setViewport(size: { width: number }): void } }).happyDOM.setViewport({ width });
}

export async function renderAt(path: string, ready: string) {
  const { QueryClient } = await import('@tanstack/react-query');
  const { createMemoryHistory } = await import('@tanstack/react-router');
  const { act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { App, createAppRouter } = await import('../../src/app.tsx');

  const container = document.createElement('div');
  document.body.append(container);
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(App, { router, queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }));
  });
  await waitForText(ready);
  return {
    container,
    router,
    async act(action: () => void) {
      await act(async () => action());
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

export function rowTexts(container: HTMLElement, selector: string): string[] {
  return [...container.querySelectorAll(selector)].map((row) =>
    [...row.querySelectorAll('td')].map((cell) => cell.textContent ?? '').join(' ').replace(/\s+/g, ' ').trim(),
  );
}

/** A Ticket detail page, once its own route has rendered rather than the board card with the same title. */
export async function renderTicket(path: string, issue: number, title: string) {
  const page = await renderAt(path, title);
  await until(() => page.container.querySelector(`[data-ticket="${issue}"]`) !== null, `Ticket ${issue} rendered`);
  return page;
}

export function buttons(container: Element): string[] {
  return [...container.querySelectorAll('button')].map((entry) => entry.textContent ?? '');
}

export async function press(page: Page, container: Element, label: string): Promise<void> {
  const match = [...container.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent === label);
  assert.ok(match, `there is a "${label}" button in: ${container.textContent ?? ''}`);
  await page.act(() => match.click());
}

/** Waits for a POST, and for the page to read `path` again after it. */
export async function reread(path: string, sent: { path: string; body: unknown }): Promise<void> {
  await until(() => posted.some((entry) => entry.path === sent.path), `${sent.path} was posted`);
  assert.deepEqual(posted.find((entry) => entry.path === sent.path), sent);
  await until(() => fetched.includes(path), `${path} was read again`);
}

export function pickStage(page: { container: HTMLElement; act: (fn: () => void) => Promise<void> }, label: string): Promise<void> {
  const rail = found(page.container, '[aria-label="Ticket stages"]');
  return page.act(() => [...rail.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.startsWith(label))!.click());
}
