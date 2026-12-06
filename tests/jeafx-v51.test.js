import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, zoneCausedBos } from '../scripts/jeafx-v41.mjs';
import { alignment, finalized, sessionStates } from '../scripts/jeafx-v51.mjs';

const time = s => Date.parse(s) / 1000;
const bar = (t, low, high, close, seconds = 900) => ({ time: time(t), end: time(t) + seconds, low, high, close });
const futures = 'FUTURES_US_INDEX';

test('CME partial bars at the replay cutoff are excluded and the settlement bar closes at 17 ET', () => {
  const cutoff = time('2026-08-12T20:00:00-04:00');
  const t = [
    { time: time('2026-08-12T14:00:00-04:00') },
    { time: time('2026-08-12T18:00:00-04:00') },
  ];
  assert.deepEqual(finalized(t, 14400, cutoff, futures).map(b => b.end), [time('2026-08-12T17:00:00-04:00')]);
});

test('session wick sweep, close back inside, and close past excursion extreme use New York time', () => {
  const build = bar('2026-08-12T09:15:00-04:00', 95, 105, 100);
  const excursion = bar('2026-08-12T09:30:00-04:00', 101, 108, 106);
  const reclaim = bar('2026-08-12T09:45:00-04:00', 101, 109, 104);
  const invalidate = bar('2026-08-12T10:00:00-04:00', 102, 110, 109.25);
  const bars = [build, excursion, reclaim, invalidate];
  const out = sessionStates(bars, bars, futures, invalidate.end);
  assert.equal(out.rangeLocked, true);
  assert.equal(out.volumeOpen, true);
  assert.deepEqual(out.current.events.map(e => [e.state, e.price]), [
    ['SWEEP_HIGH_ACTIVE', 109], ['BREAKOUT_CONTINUATION_UP', 109],
  ]);
});

test('outside continuation BOS blocks a later reclaim and both broken edges exhaust the range', () => {
  const build = bar('2026-01-12T09:15:00-05:00', 95, 105, 100);
  const breakUp = bar('2026-01-12T09:30:00-05:00', 101, 108, 106);
  breakUp.events = [{ kind: 'continuation', d: 1, close: 106 }];
  const reclaim = bar('2026-01-12T09:45:00-05:00', 97, 107, 100);
  const opposite = bar('2026-01-12T10:00:00-05:00', 94, 101, 97);
  const bars = [build, breakUp, reclaim, opposite];
  const out = sessionStates(bars, bars, futures, opposite.end);
  assert.deepEqual(out.current.events.map(e => e.state), ['BREAKOUT_CONTINUATION_UP', 'RANGE_LIQUIDITY_EXHAUSTED']);
});

test('v5.1 expands consolidation after an outside drift returns through the edge without imbalance', () => {
  const candles = [
    [100, 105, 99, 101], [101, 105, 99, 101], [101, 105, 99, 101],
    [101, 105, 99, 101], [103, 108, 101, 106], [106, 109, 101, 104],
  ].map(([open, high, low, close], i) => ({ time: i * 900, open, high, low, close }));
  const options = { start: 4, warmup: 4, tick: .25 };
  assert.equal(analyze(candles, { ...options, v51: true }).range.high, 109);
  assert.equal(analyze(candles, options).range.high, 105);
});

test('consolidation blocks entries regardless of a green gate or child bias', () => {
  const tier = mode => ({ state: { mode, zones: [], chains: [], target: [], bos: [] }, bars: [{ close: 100 }] });
  const state = alignment({ htf: tier(1), mtf: tier(0), ltf: tier(1),
    session: {}, gate: { green: true }, style: 'CONFIRMATION_FIRST' });
  assert.equal(state.status, 'MTF_CONSOLIDATION_BLOCK');
  assert.equal(state.action, 'STAND_ASIDE');
});

test('two body-close breaks outside consolidation can confirm an exit without an imbalance', () => {
  const candles = [
    [100, 105, 99, 101], [101, 105, 99, 101], [101, 105, 99, 101], [101, 105, 99, 101],
    [103, 108, 101, 106], [107, 108, 102, 105.5], [106, 107, 102, 105.25], [106, 110, 104, 109],
  ].map(([open, high, low, close], i) => ({ time: i * 900, open, high, low, close }));
  const s = analyze(candles, { start: 4, warmup: 4, tick: .25, v51: true });
  assert.equal(s.mode, 1);
  assert.equal(s.bos.at(-1).kind, 'two-BOS consolidation exit');
  assert.equal(s.bos.at(-1).target.v, 108);
});

test('confirmation first waits for the child reversal and subsequent fresh-zone retest', () => {
  const clean = { mode: 1, frozen: true, tip: { v: 120 }, zones: [], chains: [], target: [], bos: [] };
  const parent = { ...clean, zones: [{ state: 'TESTING', tap: 0 }] };
  const child = { ...clean, bos: [{ d: 1, kind: 'reversal', i: 1, closeTime: 240 }],
    zones: [{ d: 1, state: 'TESTING', first: 1, last: 1, tap: 2 }] };
  const args = {
    htf: { state: clean, bars: [{ end: 100 }] },
    mtf: { state: parent, bars: [{ end: 120 }] },
    ltf: { state: child, bars: [{ end: 120 }, { end: 240 }, { end: 360, close: 105 }] },
    gate: { green: true }, style: 'CONFIRMATION_FIRST', session: {},
  };
  assert.equal(alignment(args).action, 'LONG');
  assert.equal(alignment({ ...args, gate: { green: false } }).action, 'STAND_ASIDE');
  assert.equal(alignment({ ...args, ltf: { ...args.ltf, state: { ...child, bos: [] } } }).action, 'STAND_ASIDE');
});

test('an imbalance origin can lead into a later BOS in the same impulse', () => {
  const candle = (open, high, low, close) => ({ open, high, low, close });
  const bars = [
    candle(7834.75, 7835.25, 7832.75, 7834.25),
    candle(7834, 7837.5, 7833.5, 7837),
    candle(7836.75, 7839.75, 7835.75, 7839),
    candle(7838.75, 7840.25, 7836.25, 7838),
    candle(7838, 7850, 7837, 7849),
  ];
  const zone = { d: 1, first: 1, last: 1, zlo: 7832.75, zhi: 7835.25 };
  const event = { i: 4, d: 1 };
  assert.equal(zoneCausedBos(bars, zone, event), true);
  assert.equal(zoneCausedBos(bars.with(3, candle(7838, 7840, 7834, 7837)), zone, event), false);
  assert.equal(zoneCausedBos(bars.with(3, candle(7838, 7840, 7835.5, 7835.5)), zone, event), false);
});
