import assert from 'node:assert';
import { syncBuiltinESMExports } from 'node:module';
import { inspect } from 'node:util';

import { GlobalRegistrator } from '@happy-dom/global-registrator';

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
