import assert from 'node:assert/strict';
import { test } from 'node:test';

import { headroomNote, quotaReadout, statusLine, type QuotaSample, type WindowReading } from '../src/quota.js';

const T0 = Date.parse('2026-11-20T10:00:00.000Z');
const RESET_5H = '2026-11-20T14:00:00.000Z';
const RESET_7D = '2026-11-25T00:00:00.000Z';
const HEADROOM = { hintAbovePct: 50, hintWithinHours: 24 };

function at(minutes: number): Date {
  return new Date(T0 + minutes * 60 * 1000);
}

function sample(
  minutes: number,
  fiveHour: WindowReading | null,
  sevenDay: WindowReading | null,
  cost?: number,
  sessionId = 'a',
): QuotaSample {
  return {
    timestamp: at(minutes).toISOString(),
    sessionId,
    fiveHour,
    sevenDay,
    ...(cost === undefined ? {} : { sessionCostUSD: cost }),
  };
}

const five = (usedPct: number, resetsAt = RESET_5H): WindowReading => ({ usedPct, resetsAt });
const seven = (usedPct: number, resetsAt = RESET_7D): WindowReading => ({ usedPct, resetsAt });

/** Three ticks in each window, then spend since the last: both windows get an estimate. */
const TICKED: QuotaSample[] = [
  sample(0, five(83), seven(20), 0),
  sample(1, five(87), seven(21), 1),
  sample(2, five(91), seven(22), 3),
  sample(3, five(95), seven(23), 5),
  sample(4, five(95), seven(23), 5.4),
];

/** The numbers the status bar shows for `samples`, read off its line. */
function statusBar(samples: QuotaSample[]): Record<string, string> {
  const line = statusLine(samples.at(-1)!, samples.slice(0, -1));
  return Object.fromEntries(line.split(' · ').map((part) => part.replace('%', '').split(' ') as [string, string]));
}

/** The Headroom a readout window shows, as the page labels it, or null when it shows none. */
function shown(readout: ReturnType<typeof quotaReadout>, window: 'fiveHour' | 'sevenDay'): string | null {
  const view = readout?.[window];
  if (view === null || view === undefined || view.level === 'stale') return null;
  return view.estimate ? `~${view.headroomPct.toFixed(1)}` : String(view.headroomPct);
}

test('the Headroom shown is 100 minus what the status bar shows for the same samples, estimate and all', () => {
  const bar = statusBar(TICKED);
  assert.deepEqual(bar, { '5h': '~95.8', '7d': '~23.2' });

  const readout = quotaReadout(TICKED, HEADROOM, at(4));
  assert.equal(shown(readout, 'fiveHour'), '~4.2');
  assert.equal(shown(readout, 'sevenDay'), '~76.8');
});

test('with no rate to fit, the Headroom is 100 minus the whole-point reading, unmarked, as on the status bar', () => {
  const samples = [sample(0, five(94.4), seven(12.6))];
  assert.deepEqual(statusBar(samples), { '5h': '94', '7d': '13' });

  const readout = quotaReadout(samples, HEADROOM, at(1));
  assert.equal(shown(readout, 'fiveHour'), '6');
  assert.equal(shown(readout, 'sevenDay'), '87');
});

/** A 7d reset this many hours after the sample. */
function sevenDayResetIn(hours: number): string {
  return new Date(T0 + hours * 60 * 60 * 1000).toISOString();
}

/** The 7d row with this much Headroom, read when this share of the window is still to run. */
function sevenDayAt(headroomPct: number, pacePct: number) {
  const reading = seven(100 - headroomPct, sevenDayResetIn((7 * 24 * pacePct) / 100));
  const view = quotaReadout([sample(0, null, reading)], HEADROOM, at(0))?.sevenDay;
  assert.ok(view && view.level !== 'stale');
  return view;
}

test('a window is critical under 10% Headroom, whatever its Pace', () => {
  for (const pacePct of [1, 9, 50, 100]) {
    assert.equal(sevenDayAt(9, pacePct).level, 'critical', `at Pace ${pacePct}`);
  }
  assert.equal(sevenDayAt(10, 10).level, 'onPace', 'at the threshold is not under it');
});

test('a window is behind or ahead when its Headroom is more than 10 points from Pace', () => {
  assert.equal(sevenDayAt(32, 43).level, 'behind');
  assert.equal(sevenDayAt(33, 43).level, 'onPace', 'exactly 10 points under');
  assert.equal(sevenDayAt(43, 43).level, 'onPace');
  assert.equal(sevenDayAt(53, 43).level, 'onPace', 'exactly 10 points over');
  assert.equal(sevenDayAt(54, 43).level, 'ahead');
});

test('the 7d window is flagged as waste when Headroom is above the hint threshold and the reset is close, as for the launch hint', () => {
  const waste = (usedPct: number, hours: number) => {
    const view = quotaReadout([sample(0, null, seven(usedPct, sevenDayResetIn(hours)))], HEADROOM, at(1))?.sevenDay;
    assert.ok(view && view.level === 'ahead');
    return view.waste;
  };
  assert.equal(waste(40, 20), true);
  assert.equal(waste(50, 20), false, 'at the threshold is not above it');
  assert.equal(waste(40, 30), false, 'the reset is too far off');
});

test('waste reads the same Headroom as the launch hint, even when the shown one rounds to the threshold', () => {
  const samples = [sample(0, null, seven(49.6, sevenDayResetIn(10)))];
  assert.equal(headroomNote(samples, HEADROOM, at(1))?.hint, true);
  const readout = quotaReadout(samples, HEADROOM, at(1));
  assert.equal(shown(readout, 'sevenDay'), '50');
  const view = readout?.sevenDay;
  assert.ok(view && view.level !== 'stale');
  assert.equal(view.waste, true);
});

test('a window whose reset passed after its last sample is stale, before any Headroom level, and shows no Headroom', () => {
  const reset = at(60).toISOString();
  const readout = quotaReadout([sample(0, null, seven(95, reset))], HEADROOM, at(60));
  assert.deepEqual(readout?.sevenDay, { level: 'stale', resetsAt: reset });
});

test('the 5h row shows only at 10% Headroom or less, and never when stale', () => {
  const fiveHourShown = (reading: WindowReading, minutes = 1) =>
    quotaReadout([sample(0, reading, seven(10))], HEADROOM, at(minutes))?.fiveHour !== null;
  assert.equal(fiveHourShown(five(89)), false, '11% left');
  assert.equal(fiveHourShown(five(90)), true, '10% left');
  assert.equal(fiveHourShown(five(97)), true, '3% left');
  assert.equal(fiveHourShown(five(97), 5 * 60), false, 'stale');
});

test("the 5h row goes by the estimate when there is one, not the newest sample's reading", () => {
  // Another session reports an older, lower reading: the sample says 20% left, the estimate 4.2.
  const samples = [...TICKED, sample(5, five(80), seven(23), 1, 'b')];
  assert.equal(shown(quotaReadout(samples, HEADROOM, at(5)), 'fiveHour'), '~4.2');
});

test('with only a 5h window, and that one hidden, there is no readout', () => {
  assert.equal(quotaReadout([sample(0, five(10), null)], HEADROOM, at(1)), null);
});

/** A window's Pace, or null when its row is missing or stale. */
function pace(readout: ReturnType<typeof quotaReadout>, window: 'fiveHour' | 'sevenDay'): number | null {
  const view = readout?.[window];
  return view === null || view === undefined || view.level === 'stale' ? null : view.pacePct;
}

test("a window's Pace is the share of its time still to run, as of now", () => {
  const readout = quotaReadout([sample(0, five(95, at(150).toISOString()), seven(50, at(3 * 24 * 60).toISOString()))], HEADROOM, at(0));
  assert.equal(pace(readout, 'sevenDay')?.toFixed(1), '42.9', '3 of 7 days');
  assert.equal(pace(readout, 'fiveHour'), 50, '2.5 of 5 hours');
});

test('a newest sample more than 15 minutes old is outdated, and a fresher one is not', () => {
  const samples = [sample(0, five(10), seven(10))];
  assert.equal(quotaReadout(samples, HEADROOM, at(15))?.outdated, false);
  assert.equal(quotaReadout(samples, HEADROOM, at(16))?.outdated, true);
  assert.equal(quotaReadout(samples, HEADROOM, at(16))?.sampledAt, at(0).toISOString());
});

test('with no samples there is no readout, and a window the newest sample lacks is null', () => {
  assert.equal(quotaReadout([], HEADROOM, at(0)), null);
  const readout = quotaReadout([sample(0, five(95), seven(10)), sample(1, null, seven(11))], HEADROOM, at(2));
  assert.equal(readout?.fiveHour, null);
  assert.equal(readout?.sevenDay?.level, 'ahead');
});
