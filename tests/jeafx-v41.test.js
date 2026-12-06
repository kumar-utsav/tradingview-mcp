import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, closedBars, efficientRange, rangeFillSignal } from '../scripts/jeafx-v41.mjs';

test('replay includes the bar at its final second and excludes the next candle', () => {
  const bars = [{ time: 0 }, { time: 900 }, { time: 1800 }];
  assert.deepEqual(closedBars(bars, 900, { is_replay_started: true, current_date: 1799 }), bars.slice(0, 2));
  assert.deepEqual(closedBars(bars, 900, { is_replay_started: false }, 1799), bars.slice(0, 1));
});

test('an open one-tick gap separates spans and a testing zone cannot count toward qualification', () => {
  const first = { d: 1, first: 1, zlo: 107, zhi: 109, mitigated: 4, eligibleWhenTested: true, status: 'FILLED' };
  const second = { d: 1, first: 2, zlo: 110, zhi: 112, mitigated: 5, eligibleWhenTested: true, status: 'FILLED' };
  const defense = { d: 1, first: 4, zlo: 114, zhi: 115, state: 'TESTING', status: 'FILLED' };
  const gap = { d: 1, first: 3, remLo: 105.75, remHi: 106, status: 'PARTIALLY_FILLED' };
  const input = {
    bars: Array.from({ length: 6 }, () => ({ low: 114, high: 116, close: 115 })),
    i: 5, mode: 1, guard: { i: 0, v: 100 }, tip: { v: 120 },
    chains: [first, second, defense, gap], defending: [defense], pivots: [],
  };
  const er = efficientRange(input);
  assert.deepEqual([er.low, er.high, er.rl], [106, 114, 106]);
  assert.equal(er.defense, defense);
  assert.equal(efficientRange({ ...input, chains: [first, defense, gap] }), undefined);
  const intervening = { ...gap, remLo: 109.75, remHi: 110 };
  assert.equal(efficientRange({ ...input, chains: [...input.chains, intervening] }), undefined);
});

test('range-fill activates from a zone fail or second tap, mirrors, and respects the same-bar sweep guard', () => {
  const demand = { near: 114, rl: 106, defense: { failure: 5 }, mitigated: [] };
  assert.equal(rangeFillSignal({ close: 113, high: 116, low: 107 }, 5, -1, demand, 100), 'ACTIVATE');
  assert.equal(rangeFillSignal({ close: 113, high: 116, low: 106 }, 5, -1, demand, 100), 'SWEPT');
  assert.equal(rangeFillSignal({ close: 114, high: 116, low: 106 }, 5, -1, demand, 100), 'NONE');
  assert.equal(rangeFillSignal({ close: 99, high: 116, low: 99 }, 5, -1, demand, 100), 'NONE');
  const supply = { near: 110, rl: 120, mitigated: [{ zlo: 108, zhi: 110, secondTap: 5 }] };
  assert.equal(rangeFillSignal({ close: 112, high: 114, low: 109 }, 5, 1, supply, 126), 'ACTIVATE');
  assert.equal(rangeFillSignal({ close: 112, high: 120, low: 109 }, 5, 1, supply, 126), 'SWEPT');
  assert.equal(rangeFillSignal({ close: 112, high: 114, low: 111 }, 5, 1, supply, 126), 'NONE');
});

test('one-tick imbalance merges, partially fills, then hands off to first-tap testing', () => {
  const values = [
    [100, 101, 99, 100], [100, 102, 100, 101.75], [102, 103, 101.25, 102.75],
    [103, 104, 102.75, 103.75], [103, 103.75, 102, 103.5],
    [103, 104, 101, 103], [103, 104, 102, 103.5], [103.5, 104, 103, 103.5],
  ];
  const bars = values.map(([open, high, low, close], i) => ({ time: i * 900, open, high, low, close }));
  const options = { start: 4, warmup: 4, tick: .25 };
  const merged = analyze(bars.slice(0, 5), options).chains[0];
  assert.deepEqual([merged.first, merged.last, merged.lo, merged.hi, merged.remHi], [1, 2, 101, 102.75, 102]);
  assert.equal(merged.status, 'PARTIALLY_FILLED');
  const tapped = analyze(bars.slice(0, 6), options).chains[0];
  assert.equal(tapped.status, 'FILLED');
  assert.equal(tapped.state, 'TESTING');
  assert.equal(analyze(bars.slice(0, 7), options).chains[0].state, 'TESTING');
  assert.equal(analyze(bars, options).chains[0].state, 'MITIGATED');
});

test('a large gap-free span still needs continuous wick coverage to qualify by size', () => {
  const box = { d: -1, first: 1, remLo: 114, remHi: 114.25, status: 'UNFILLED' };
  const defending = { d: -1, first: 1, zlo: 101, zhi: 102, state: 'ACTIVE' };
  const input = {
    bars: [{ low: 100, high: 114 }, { low: 104, high: 109 }, { low: 102, high: 114, close: 108 }],
    i: 2, mode: -1, guard: { i: 0, v: 120 }, tip: { v: 100 },
    chains: [box, defending], defending: [defending], pivots: [],
  };
  const range = efficientRange(input);
  assert.deepEqual([range.low, range.high, range.rl, range.qualification], [102, 114, 114, 'continuous wick revisits']);
  const noCoverage = { ...input, bars: [input.bars[0], input.bars[1], { low: 103, high: 114, close: 108 }] };
  assert.equal(efficientRange(noCoverage), undefined);
});
