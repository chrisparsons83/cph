import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { after, before, test } from 'node:test';

import { registerDom, unregisterDom } from './helpers/page.ts';

before(() => {
  registerDom();
});

after(async () => {
  await unregisterDom();
});

// Unpatched, Node prints the whole happy-dom tree for a failing DOM assert and diffs it, which
// grows by gigabytes outside the heap until the machine runs out (#114).
test('a failing assert on a DOM element finishes quickly with a short message', () => {
  document.body.innerHTML = `<div>${'<p class="danger">careful</p>'.repeat(50)}</div>`;
  const started = Date.now();

  assert.throws(
    () => assert.equal(document.querySelector('.danger'), null),
    (error: Error) => {
      assert.match(error.message, /<p class="danger">careful<\/p>/);
      assert.ok(error.message.length < 600, `message is ${String(error.message.length)} characters`);
      return true;
    },
  );
  assert.throws(() => assert.deepEqual(document.querySelector('div'), null), /<div><p class="danger">/);
  assert.throws(() => assert.notEqual(document.body, document.body), /<body>/);

  assert.ok(Date.now() - started < 1_000, 'the failing asserts took under a second');
});

test('passing DOM asserts still pass', () => {
  document.body.innerHTML = '<p class="danger">careful</p>';
  const danger = document.querySelector('.danger');

  assert.equal(danger, document.body.firstChild);
  assert.notEqual(danger, null);
  assert.equal(document.querySelector('.missing'), null);
});

test('a DOM element prints as its cut-down HTML', () => {
  document.body.innerHTML = `<p>${'x'.repeat(1_000)}</p>`;
  const printed = inspect(document.body);

  assert.ok(printed.startsWith('<body><p>xxx'), printed.slice(0, 40));
  assert.ok(printed.length < 300, `printed ${String(printed.length)} characters`);
});
