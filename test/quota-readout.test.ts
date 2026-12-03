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
  sample(0, five(40), seven(20), 0),
  sample(1, five(44), seven(21), 1),
  sample(2, five(48), seven(22), 3),
  sample(3, five(52), seven(23), 5),
  sample(4, five(52), seven(23), 5.4),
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
  assert.deepEqual(bar, { '5h': '~52.8', '7d': '~23.2' });

  const readout = quotaReadout(TICKED, HEADROOM, at(4));
  assert.equal(shown(readout, 'fiveHour'), '~47.2');
  assert.equal(shown(readout, 'sevenDay'), '~76.8');
});

test('with no rate to fit, the Headroom is 100 minus the whole-point reading, unmarked, as on the status bar', () => {
  const samples = [sample(0, five(40.4), seven(12.6))];
  assert.deepEqual(statusBar(samples), { '5h': '40', '7d': '13' });

  const readout = quotaReadout(samples, HEADROOM, at(1));
  assert.equal(shown(readout, 'fiveHour'), '60');
  assert.equal(shown(readout, 'sevenDay'), '87');
});

/** The level of each window for one sample read a minute later. */
function levels(fiveHour: WindowReading | null, sevenDay: WindowReading | null, minutes = 1) {
  const readout = quotaReadout([sample(0, fiveHour, sevenDay)], HEADROOM, at(minutes));
  return { fiveHour: readout?.fiveHour?.level ?? null, sevenDay: readout?.sevenDay?.level ?? null };
}

test('a window is critical under 10% Headroom and low under 25%', () => {
  assert.deepEqual(levels(five(91), seven(90)), { fiveHour: 'critical', sevenDay: 'low' });
  assert.deepEqual(levels(five(76), seven(75)), { fiveHour: 'low', sevenDay: 'ok' });
});

/** A 7d reset this many hours after the sample. */
function sevenDayResetIn(hours: number): string {
  return new Date(T0 + hours * 60 * 60 * 1000).toISOString();
}

test('the 7d window is waste when Headroom is above the hint threshold and the reset is close, as for the launch hint', () => {
  assert.equal(levels(null, seven(40, sevenDayResetIn(20))).sevenDay, 'waste');
  assert.equal(levels(null, seven(50, sevenDayResetIn(20))).sevenDay, 'ok', 'at the threshold is not above it');
  assert.equal(levels(null, seven(40, sevenDayResetIn(30))).sevenDay, 'ok', 'the reset is too far off');
});

test('waste reads the same Headroom as the launch hint, even when the shown one rounds to the threshold', () => {
  const samples = [sample(0, null, seven(49.6, sevenDayResetIn(10)))];
  assert.equal(headroomNote(samples, HEADROOM, at(1))?.hint, true);
  const readout = quotaReadout(samples, HEADROOM, at(1));
  assert.equal(shown(readout, 'sevenDay'), '50');
  assert.equal(readout?.sevenDay?.level, 'waste');
});

test('the 5h window is never waste', () => {
  assert.deepEqual(levels(five(0, sevenDayResetIn(1)), seven(0, sevenDayResetIn(1))), { fiveHour: 'ok', sevenDay: 'waste' });
});

test('a window whose reset passed after its last sample is stale, before any Headroom level, and shows no Headroom', () => {
  const readout = quotaReadout([sample(0, five(95), seven(10))], HEADROOM, at(5 * 60));
  assert.deepEqual(readout?.fiveHour, { level: 'stale', resetsAt: RESET_5H });
  assert.equal(readout?.sevenDay?.level, 'ok');
});

test('a newest sample more than 15 minutes old is outdated, and a fresher one is not', () => {
  const samples = [sample(0, five(10), seven(10))];
  assert.equal(quotaReadout(samples, HEADROOM, at(15))?.outdated, false);
  assert.equal(quotaReadout(samples, HEADROOM, at(16))?.outdated, true);
  assert.equal(quotaReadout(samples, HEADROOM, at(16))?.sampledAt, at(0).toISOString());
});

test('with no samples there is no readout, and a window the newest sample lacks is null', () => {
  assert.equal(quotaReadout([], HEADROOM, at(0)), null);
  const readout = quotaReadout([sample(0, five(10), seven(10)), sample(1, null, seven(11))], HEADROOM, at(2));
  assert.equal(readout?.fiveHour, null);
  assert.equal(readout?.sevenDay?.level, 'ok');
});
