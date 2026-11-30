import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fitQuota, type QuotaSample } from '../src/quota.js';

const T0 = Date.parse('2026-11-20T10:00:00.000Z');
const RESET_5H = '2026-11-20T14:00:00.000Z';
const RESET_7D = '2026-11-25T00:00:00.000Z';

function at(minutes: number): Date {
  return new Date(T0 + minutes * 60 * 1000);
}

/** One sample: `[usedPct, resetsAt]` for the 7d window, and what its session has cost so far. */
function week(minutes: number, sessionId: string, usedPct: number, cost?: number, resetsAt = RESET_7D): QuotaSample {
  return {
    timestamp: at(minutes).toISOString(),
    sessionId,
    fiveHour: null,
    sevenDay: { usedPct, resetsAt },
    ...(cost === undefined ? {} : { sessionCostUSD: cost }),
  };
}

test('the rate is the points between ticks over what every session spent between them', () => {
  const samples = [
    week(0, 'a', 10, 1),
    week(1, 'b', 10, 5),
    week(2, 'a', 11, 2), // first tick: nothing before it counts
    week(3, 'b', 11, 8), // b spends 3
    week(4, 'a', 12, 4), // second tick: a spends 2
    week(5, 'b', 13, 11), // third tick: b spends 3
    week(6, 'a', 13, 50), // after the last tick, so no point has paid for it yet
  ];

  // 2 points (11 to 13) over $8.
  assert.equal(fitQuota(samples).rate('sevenDay', at(6)), 0.25);
});

test('a session whose cost drops starts a new baseline, never negative spend', () => {
  const samples = [
    week(0, 'a', 10, 20),
    week(1, 'a', 11, 21),
    week(2, 'a', 11, 3), // resumed: its total went down
    week(3, 'a', 12, 5), // $2 since the new baseline
    week(4, 'a', 13, 11), // $6
  ];

  assert.equal(fitQuota(samples).rate('sevenDay', at(4)), 0.25);
});

/** An instance with three ticks, two points over `dollars`, starting at `minutes`. */
function ticked(minutes: number, sessionId: string, dollars: number, resetsAt = RESET_7D): QuotaSample[] {
  return [
    week(minutes, sessionId, 20, 0, resetsAt),
    week(minutes + 1, sessionId, 21, 1, resetsAt),
    week(minutes + 2, sessionId, 22, 1 + dollars / 2, resetsAt),
    week(minutes + 3, sessionId, 23, 1 + dollars, resetsAt),
  ];
}

const NEXT_RESET_7D = '2026-12-02T00:00:00.000Z';
/** Minutes from T0 to a moment a day into the instance that follows `RESET_7D`. */
const NEXT_WEEK = 6 * 24 * 60;

test('with fewer than 3 ticks in the current window instance, the rate comes from the previous one', () => {
  const previous = ticked(0, 'a', 4);
  const current = [
    week(NEXT_WEEK, 'b', 1, 0, NEXT_RESET_7D),
    week(NEXT_WEEK + 1, 'b', 2, 1, NEXT_RESET_7D),
    week(NEXT_WEEK + 2, 'b', 3, 11, NEXT_RESET_7D),
  ];

  assert.equal(fitQuota([...previous, ...current]).rate('sevenDay', at(NEXT_WEEK + 2)), 0.5);

  // The third tick is enough: the current instance now speaks for itself.
  const third = week(NEXT_WEEK + 3, 'b', 4, 21, NEXT_RESET_7D);
  const fitted = fitQuota([...previous, ...current, third]);
  assert.equal(fitted.rate('sevenDay', at(NEXT_WEEK + 3)), 0.1);
  assert.equal(fitted.rate('sevenDay', at(2)), 0.5, 'an earlier moment keeps its own instance');
});

test('a moment no sample covered takes the rate of the instance before it', () => {
  assert.equal(fitQuota(ticked(0, 'a', 4)).rate('sevenDay', at(NEXT_WEEK)), 0.5);
});

test('with neither the current instance nor the previous one fitted, there is no rate', () => {
  const twoTicks = ticked(0, 'a', 4).slice(0, 3);
  assert.equal(fitQuota(twoTicks).rate('sevenDay', at(2)), null);
  assert.equal(fitQuota([]).rate('sevenDay', at(2)), null);
  // A fitted instance says nothing about the time before it, and only one instance back is asked.
  const lastWeek = -7 * 24 * 60;
  assert.equal(fitQuota(ticked(0, 'a', 4)).rate('sevenDay', at(lastWeek)), null);
  const skipped = [...ticked(0, 'a', 4), week(NEXT_WEEK, 'b', 1, 0, NEXT_RESET_7D)];
  assert.equal(fitQuota(skipped).rate('sevenDay', at(NEXT_WEEK + 7 * 24 * 60)), null);
  assert.equal(fitQuota(ticked(0, 'a', 4)).rate('fiveHour', at(2)), null, 'each window is fitted apart');
});

test('a reset time that wanders by a moment is still the same instance, and a stale reading is no tick', () => {
  const wandered = '2026-11-25T00:00:30.000Z';
  const samples = [
    week(0, 'a', 10, 0),
    week(0, 'idle', 10, 7),
    week(1, 'a', 11, 1),
    week(2, 'idle', 10, 7), // an idle session still reporting what it last saw
    week(3, 'a', 11, 2),
    week(4, 'a', 12, 3, wandered),
    week(5, 'a', 13, 5),
  ];

  assert.equal(fitQuota(samples).rate('sevenDay', at(5)), 0.5);
});

test('the 5h window is fitted over its own readings and its own five-hour instances', () => {
  const both = ticked(0, 'a', 4).map((sample, index) => ({ ...sample, fiveHour: { usedPct: 40 + 4 * index, resetsAt: RESET_5H } }));
  const fitted = fitQuota(both);

  assert.equal(fitted.rate('fiveHour', at(3)), 2);
  assert.equal(fitted.rate('sevenDay', at(3)), 0.5);
  assert.equal(fitted.rate('fiveHour', at(5 * 60)), 2, 'after its reset the instance is the previous one');
});

test('samples from before the cost was recorded give no ticks', () => {
  const old = [week(0, 'a', 10), week(1, 'a', 11), week(2, 'a', 12), week(3, 'a', 13)];
  assert.equal(fitQuota(old).rate('sevenDay', at(3)), null);
  assert.equal(fitQuota([...old, ...ticked(10, 'a', 4)]).rate('sevenDay', at(13)), 0.5);
});

test('a window already at 100% is never estimated above it', () => {
  const samples = [
    week(0, 'a', 96, 0),
    week(1, 'a', 97, 1),
    week(2, 'a', 98, 3),
    week(3, 'a', 99, 5),
    week(4, 'a', 100, 5),
    week(5, 'a', 100, 9), // spent since the last tick, which cannot lift 100% any higher
  ];

  const fitted = fitQuota(samples);
  assert.equal(fitted.usedNow('sevenDay', { usedPct: 100, resetsAt: RESET_7D }, at(6)), 100);
});
