import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { writePendingLaunch, type PendingSession } from '../src/pending.js';
import { EventStore } from '../src/store.js';

function tempStore(t: TestContext): EventStore {
  const home = mkdtempSync(join(tmpdir(), 'cph-store-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return new EventStore({ home });
}

/** What was written to stderr while `run` ran. */
function stderrDuring(t: TestContext, run: () => void): string {
  let written = '';
  const write = t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    written += String(chunk);
    return true;
  });
  try {
    run();
  } finally {
    write.mock.restore();
  }
  return written;
}

/** The fsyncs and renames made while `run` ran, in order. */
function syncsDuring(t: TestContext, run: () => void): string[] {
  const calls: string[] = [];
  const { fsyncSync, renameSync } = fs;
  const mocks = [
    t.mock.method(fs, 'fsyncSync', (fd: number) => {
      calls.push('fsync');
      fsyncSync(fd);
    }),
    t.mock.method(fs, 'renameSync', (from: string, to: string) => {
      calls.push('rename');
      renameSync(from, to);
    }),
  ];
  // Makes the mocks reach modules that import these functions by name.
  syncBuiltinESMExports();
  try {
    run();
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
  return calls;
}

const FIRST = '{"v":1,"id":"evt_1","ts":"2026-12-11T02:00:00.000Z","type":"test.first"}';
const SECOND = '{"v":1,"id":"evt_2","ts":"2026-12-11T02:00:01.000Z","type":"test.second"}';

/** What a crash mid-write has left at the end of a log. */
const DAMAGE = [
  ['a run of NUL bytes', '\0'.repeat(1349)],
  ['a run of NUL bytes and a newline', `${'\0'.repeat(1349)}\n`],
  ['a half-written line', '{"v":1,"id":"evt_3","ts":"2026-12'],
  ['a half-written line and a newline', '{"v":1,"id":"evt_3","ts":"2026-12\n'],
] as const;

for (const [name, damage] of DAMAGE) {
  test(`a log ending in ${name} reads every earlier event and warns once`, (t) => {
    const store = tempStore(t);
    writeFileSync(store.paths.events, `${FIRST}\n${SECOND}\n${damage}`);

    const warnings = stderrDuring(t, () => {
      for (let read = 0; read < 3; read += 1) {
        assert.deepEqual(
          store.readEvents().map((event) => event.id),
          ['evt_1', 'evt_2'],
        );
      }
    });

    assert.equal(warnings, 'cph: events.jsonl line 3 is damaged, likely by a crash mid-write; skipped it\n');
  });
}

for (const [name, damage] of DAMAGE) {
  test(`an event appended after ${name} reads back, and the damage stays where it was`, (t) => {
    const store = tempStore(t);
    const before = `${FIRST}\n${SECOND}\n${damage}`;
    writeFileSync(store.paths.events, before);

    const appended = store.append({ type: 'test.third' });
    let ids: string[] = [];
    let types: string[] = [];
    const warnings = stderrDuring(t, () => {
      const events = store.readEvents();
      ids = events.map((event) => event.id);
      types = events.map((event) => event.type);
    });

    assert.equal(warnings, '');
    assert.equal(appended.type, 'test.third', 'append returns the caller’s event, not the marker');
    assert.deepEqual(types, ['test.first', 'test.second', 'store.damaged', 'test.third']);
    assert.equal(ids.at(-1), appended.id);
    assert.ok(readFileSync(store.paths.events, 'utf8').startsWith(before), 'nothing already in the log changed');

    store.append({ type: 'test.fourth' });
    assert.deepEqual(
      store.readEvents().map((event) => event.type),
      ['test.first', 'test.second', 'store.damaged', 'test.third', 'test.fourth'],
    );
  });
}

test('the marker and the event go onto a damaged log in one write', (t) => {
  const store = tempStore(t);
  writeFileSync(store.paths.events, `${FIRST}\nnot json`);
  const appends = t.mock.method(fs, 'appendFileSync');
  // Makes the mock reach the store, which imports the function by name.
  syncBuiltinESMExports();
  try {
    store.append({ type: 'test.second' });
    assert.equal(appends.mock.callCount(), 1);
  } finally {
    appends.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a final event that only lost its newline is read, before and after another append', (t) => {
  const store = tempStore(t);
  writeFileSync(store.paths.events, `${FIRST}\n${SECOND}`);
  assert.deepEqual(
    store.readEvents().map((event) => event.id),
    ['evt_1', 'evt_2'],
  );

  store.append({ type: 'test.third' });

  assert.deepEqual(
    store.readEvents().map((event) => event.type),
    ['test.first', 'test.second', 'store.damaged', 'test.third'],
  );
});

test('a bad line followed by a normal event stops the read, naming the physical line', (t) => {
  const store = tempStore(t);
  writeFileSync(store.paths.events, `${FIRST}\n\n\nnot json\n\n${SECOND}\n`);

  assert.throws(() => store.readEvents(), { message: 'events.jsonl line 4 is not valid JSON' });
});

test('two bad lines before a marker still stop the read', (t) => {
  const store = tempStore(t);
  const marker = '{"v":1,"id":"evt_3","ts":"2026-12-11T02:00:02.000Z","type":"store.damaged"}';
  writeFileSync(store.paths.events, `${FIRST}\nnot json\nnor this\n${marker}\n`);

  assert.throws(() => store.readEvents(), { message: 'events.jsonl line 2 is not valid JSON' });
});

test('a blank line and a spare marker after a valid line are harmless', (t) => {
  const store = tempStore(t);
  const marker = '{"v":1,"id":"evt_3","ts":"2026-12-11T02:00:02.000Z","type":"store.damaged"}';
  writeFileSync(store.paths.events, `${FIRST}\n\n${marker}\n${SECOND}\n`);

  assert.deepEqual(
    store.readEvents().map((event) => event.id),
    ['evt_1', 'evt_3', 'evt_2'],
  );
});

test('putBlob rewrites a blob a crash left empty', (t) => {
  const store = tempStore(t);
  const hash = store.putBlob('the spec');
  writeFileSync(store.blobPath(hash), '');

  assert.equal(store.putBlob('the spec'), hash);

  assert.equal(store.readBlob(hash), 'the spec');
});

test('appends, blobs and pending launches are fsynced, the last two before the rename', (t) => {
  const store = tempStore(t);

  assert.deepEqual(
    syncsDuring(t, () => store.append({ type: 'test.first' })),
    ['fsync'],
  );
  assert.deepEqual(
    syncsDuring(t, () => store.putBlob('the spec')),
    ['fsync', 'rename'],
  );
  assert.deepEqual(
    syncsDuring(t, () =>
      writePendingLaunch<PendingSession>(store, {
        key: 'acme/widgets#42',
        kind: 'grill',
        project: { repo: 'acme/widgets' },
        issue: 42,
        route: { harness: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' },
        prompt: '/grill 42',
      }),
    ),
    ['fsync', 'rename'],
  );
});
