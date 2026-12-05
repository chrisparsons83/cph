import { test } from 'node:test';
import assert from 'node:assert/strict';

test('throwaway: CI turns red on a failing test (#116)', () => {
  assert.equal(1, 2);
});
