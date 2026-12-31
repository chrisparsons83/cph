import assert from 'node:assert/strict';
import { request } from 'node:http';
import { networkInterfaces } from 'node:os';
import { test, type TestContext } from 'node:test';

import { createTestEnv } from './helpers/harness.js';

async function eventually<T>(read: () => T, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000;
  let value = read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    value = read();
  }
  return value;
}

/** A non-loopback address this machine owns in that family, when it has one. */
function localAddress(family: 'IPv4' | 'IPv6' = 'IPv4'): string | undefined {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      // A link-local IPv6 address needs a zone to bind, so only global ones count.
      if (address.family === family && !address.internal && !address.address.startsWith('fe80:')) {
        return address.address;
      }
    }
  }
  return undefined;
}

/** A non-loopback address to bind in that family, or a skip when this machine has none. */
function addressOrSkip(t: TestContext, family: 'IPv4' | 'IPv6' = 'IPv4'): string | undefined {
  const address = localAddress(family);
  if (address === undefined) {
    t.skip(`this machine has no non-loopback ${family} address`);
  }
  return address;
}

/** An IPv6 address with all eight groups written out in four digits. */
function spelledOut(address: string): string {
  const [head = '', tail = ''] = address.split('::');
  const before = head === '' ? [] : head.split(':');
  const after = tail === '' ? [] : tail.split(':');
  const groups = address.includes('::') ? [...before, ...Array<string>(8 - before.length - after.length).fill('0'), ...after] : before;
  return groups.map((group) => group.padStart(4, '0')).join(':');
}

/** Asks for a path with a chosen `Host`, so a test can impersonate another name on the socket. */
function getWithHost(pageUrl: string, host: string, path = 'api/projects'): Promise<number | undefined> {
  const url = new URL(path, pageUrl);
  return new Promise((resolve, reject) => {
    request({ host: url.hostname.replace(/^\[|\]$/g, ''), port: url.port, path: url.pathname, headers: { host } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    })
      .once('error', reject)
      .end();
  });
}

function orcaRepo(id: string, displayName: string, remote: Record<string, unknown> | null): Record<string, unknown> {
  return { id, displayName, path: `/projects/${displayName}`, kind: 'git', gitRemoteIdentity: remote };
}

test('cph ui listens on localhost only and opens the browser at the page', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const ui = await env.startUi();
  assert.match(ui.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);

  const opened = await eventually(() => env.logs('browser'), (calls) => calls.length > 0);
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0]!.argv, [ui.url]);

  const projects = await ui.getJson('api/projects');
  assert.equal(projects.status, 200);

  // A page on another site that rebinds its own name to 127.0.0.1 still sends its own Host.
  assert.equal(await getWithHost(ui.url, 'evil.example:80'), 403);
});

test('cph ui --host serves that address and loopback, printing both URLs', async (t) => {
  const address = addressOrSkip(t);
  if (address === undefined) {
    return;
  }
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const ui = await env.startUi({ args: ['--host', address] });
  const page = new URL(ui.url);
  assert.equal(page.hostname, address);
  assert.equal(ui.url, `http://${address}:${page.port}/`);

  // The phone opens the printed URL, so its Host is the configured address.
  assert.equal((await ui.getJson('api/projects')).status, 200);
  // Loopback names stay allowed even when the server names another address.
  assert.equal(await getWithHost(ui.url, `127.0.0.1:${page.port}`), 200);
  assert.equal(await getWithHost(ui.url, `localhost:${page.port}`), 200);
  // A DNS-rebinding page still sends a foreign Host.
  assert.equal(await getWithHost(ui.url, 'evil.example'), 403);

  // This machine's own browser keeps loopback, on the same port, and that is the URL it opens.
  const local = `http://127.0.0.1:${page.port}/`;
  assert.ok(ui.output().includes(local), `the output names ${local}: ${ui.output()}`);
  assert.equal((await fetch(new URL('api/projects', local))).status, 200);
  const opened = await eventually(() => env.logs('browser'), (calls) => calls.length > 0);
  assert.deepEqual(opened[0]!.argv, [local]);
});

test('cph ui --host reports a loopback port another server already holds', async (t) => {
  const address = addressOrSkip(t);
  if (address === undefined) {
    return;
  }
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const first = await env.startUi();
  const port = new URL(first.url).port;
  await assert.rejects(env.startUi({ args: ['--host', address, '--port', port] }), (error: Error) => {
    assert.match(error.message, new RegExp(`port ${port} is in use`));
    return true;
  });
});

test('cph ui refuses a wildcard --host with a clear error', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  // Names that resolve to every interface are caught once the socket reports what it bound.
  for (const host of ['0.0.0.0', '::', '0:0::0', '::ffff:0.0.0.0', '0', '0x0']) {
    await assert.rejects(env.startUi({ args: ['--host', host] }), (error: Error) => {
      assert.match(error.message, /--host must name one address/);
      assert.ok(error.message.includes(host), `the error names ${host}: ${error.message}`);
      return true;
    });
  }
});

test('cph ui --host prints an IPv6 literal in the canonical form the phone sends', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const ui = await env.startUi({ args: ['--host', '0:0:0:0:0:0:0:1'] });
  assert.match(ui.url, /^http:\/\/\[::1\]:\d+\/$/);
  assert.equal((await ui.getJson('api/projects')).status, 200);
});

test('cph ui --host accepts a long-form IPv6 address under its canonical Host', async (t) => {
  const address = addressOrSkip(t, 'IPv6');
  if (address === undefined) {
    return;
  }
  const env = createTestEnv();
  t.after(() => env.cleanup());

  // Spell every group out in full, as a human might paste it from `ip addr`.
  const long = spelledOut(new URL(`http://[${address}]`).hostname.slice(1, -1));
  const ui = await env.startUi({ args: ['--host', long] });
  const page = new URL(ui.url);
  assert.equal(await getWithHost(ui.url, page.host), 200);
});

test('cph ui reports a --host name that does not resolve', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await assert.rejects(env.startUi({ args: ['--host', 'no-such-host.invalid'] }), (error: Error) => {
    assert.match(error.message, /cannot bind to "no-such-host\.invalid": the name does not resolve/);
    return true;
  });
});

test('cph ui reports an address this machine cannot bind', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  await assert.rejects(env.startUi({ args: ['--host', '203.0.113.7'] }), (error: Error) => {
    assert.match(error.message, /cannot bind to "203\.0\.113\.7"/);
    assert.match(error.message, /Tailscale|no such address/i);
    return true;
  });
});

test('a configured host still refuses non-JSON and foreign-origin posts', async (t) => {
  const address = addressOrSkip(t);
  if (address === undefined) {
    return;
  }
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const ui = await env.startUi({ args: ['--host', address] });
  const page = new URL(ui.url);
  const post = (headers: Record<string, string>) =>
    fetch(new URL('api/launch', ui.url), {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    }).then((response) => response.status);

  assert.equal(await post({ 'content-type': 'text/plain' }), 415);
  assert.equal(await post({ 'content-type': 'application/json', origin: 'https://evil.example' }), 403);
  // The page's own Origin matches its Host, so the guards let the request reach the handler.
  assert.equal(await post({ 'content-type': 'application/json', origin: page.origin }), 400);
});

test('the projects API lists Orca repos with a GitHub remote and hides the rest', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setRepos([
    orcaRepo('r1', 'widgets', {
      canonicalKey: 'github.com/acme/widgets',
      remoteName: 'origin',
      remoteUrl: 'git@github.com:acme/widgets.git',
    }),
    orcaRepo('r2', 'scratch', null),
    orcaRepo('r3', 'mirror', {
      canonicalKey: 'gitlab.com/acme/mirror',
      remoteName: 'origin',
      remoteUrl: 'git@gitlab.com:acme/mirror.git',
    }),
    orcaRepo('r4', 'gadgets', {
      canonicalKey: 'github.com/acme/gadgets',
      remoteName: 'origin',
      remoteUrl: 'https://github.com/acme/gadgets.git',
    }),
  ]);

  const ui = await env.startUi();
  const projects = await ui.getJson('api/projects');

  assert.equal(projects.status, 200);
  assert.deepEqual(projects.body, {
    projects: [
      { id: 'r4', name: 'gadgets', repo: 'acme/gadgets', path: '/projects/gadgets' },
      { id: 'r1', name: 'widgets', repo: 'acme/widgets', path: '/projects/widgets' },
    ],
  });
  assert.ok(
    env.logs('orca-ide').some((call) => call.argv.join(' ') === 'repo list --json'),
    'reads the repos from orca-ide repo list',
  );
});

test('the projects API sorts Projects by name ignoring case', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setRepos([
    orcaRepo('r1', 'ff-league-tracking', {
      canonicalKey: 'github.com/acme/ff-league-tracking',
      remoteName: 'origin',
      remoteUrl: 'git@github.com:acme/ff-league-tracking.git',
    }),
    orcaRepo('r2', 'cph', {
      canonicalKey: 'github.com/acme/cph',
      remoteName: 'origin',
      remoteUrl: 'git@github.com:acme/cph.git',
    }),
    orcaRepo('r3', 'FantasyOTH', {
      canonicalKey: 'github.com/acme/FantasyOTH',
      remoteName: 'origin',
      remoteUrl: 'git@github.com:acme/FantasyOTH.git',
    }),
  ]);

  const ui = await env.startUi();
  const projects = await ui.getJson('api/projects');

  assert.equal(projects.status, 200);
  assert.deepEqual(projects.body, {
    projects: [
      { id: 'r2', name: 'cph', repo: 'acme/cph', path: '/projects/cph' },
      { id: 'r3', name: 'FantasyOTH', repo: 'acme/FantasyOTH', path: '/projects/FantasyOTH' },
      { id: 'r1', name: 'ff-league-tracking', repo: 'acme/ff-league-tracking', path: '/projects/ff-league-tracking' },
    ],
  });
});

test('the projects API orders Projects with the same name by repo', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.setRepos([
    orcaRepo('r1', 'widgets', {
      canonicalKey: 'github.com/zeta/widgets',
      remoteName: 'origin',
      remoteUrl: 'git@github.com:zeta/widgets.git',
    }),
    orcaRepo('r2', 'widgets', {
      canonicalKey: 'github.com/acme/widgets',
      remoteName: 'origin',
      remoteUrl: 'git@github.com:acme/widgets.git',
    }),
  ]);

  const ui = await env.startUi();
  const projects = await ui.getJson('api/projects');

  assert.equal(projects.status, 200);
  assert.deepEqual(projects.body, {
    projects: [
      { id: 'r2', name: 'widgets', repo: 'acme/widgets', path: '/projects/widgets' },
      { id: 'r1', name: 'widgets', repo: 'zeta/widgets', path: '/projects/widgets' },
    ],
  });
});

function started(attempt: string, issue: number, ts: string): Record<string, unknown> {
  return {
    v: 1,
    id: `evt_${attempt}`,
    ts,
    type: 'attempt.started',
    attempt,
    ticket: { repo: 'acme/widgets', issue, key: `acme/widgets#${issue}` },
    phase: 'build',
    kind: 'implement',
    worktree: `/worktrees/issue-${issue}`,
    branch: `issue-${issue}`,
    route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high', harnessVersion: '2.1.328' },
    tier: 'haiku-high',
    tags: [],
  };
}

test('the in-flight API lists Attempts that have not ended', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  env.appendEvent(started('att_done', 1, '2026-11-20T10:00:00.000Z'));
  env.appendEvent(started('att_open', 2, '2026-11-21T10:00:00.000Z'));
  env.appendEvent({
    v: 1,
    id: 'evt_end',
    ts: '2026-11-20T11:00:00.000Z',
    type: 'attempt.ended',
    attempt: 'att_done',
    via: 'menu',
    reason: 'done',
  });

  const ui = await env.startUi();
  const inFlight = await ui.getJson('api/in-flight');

  assert.equal(inFlight.status, 200, JSON.stringify(inFlight.body));
  assert.deepEqual(inFlight.body, {
    attempts: [
      {
        id: 'att_open',
        ticket: 'acme/widgets#2',
        repo: 'acme/widgets',
        issue: 2,
        kind: 'implement',
        tier: 'haiku-high',
        route: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' },
        startedAt: '2026-11-21T10:00:00.000Z',
        worktree: '/worktrees/issue-2',
        endedAt: null,
        inFlight: true,
        endReason: null,
        review: { available: true, reason: null },
        escalation: { refused: null, tiers: ['sonnet-high', 'opus-medium', 'opus-high'] },
        finished: false,
        needsMark: false,
        blame: null,
        note: null,
      },
    ],
  });
});

test('cph ui serves the built page at the root and at deep links', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const ui = await env.startUi();
  for (const path of ['', 'projects/acme/widgets', 'projects/acme/widgets/tickets/7']) {
    const response = await fetch(new URL(path, ui.url));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await response.text(), /<div id="root">/);
  }
  assert.equal((await ui.getJson('api/nothing-here')).status, 404);
});

test('cph ui --dev serves the source page through Vite and keeps the API', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const ui = await env.startUi({ args: ['--dev'] });
  // Vite rewrites index.html to load its client and the source entry, rather than dist/web.
  const page = await fetch(new URL('recent', ui.url));
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  const html = await page.text();
  assert.match(html, /\/@vite\/client/);
  assert.match(html, /\/src\/main\.tsx/);
  assert.equal((await fetch(new URL('@vite/client', ui.url))).status, 200);
  assert.equal((await ui.getJson('api/projects')).status, 200);
  await ui.stop();
});
