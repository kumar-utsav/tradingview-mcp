import { pathToFileURL } from 'node:url';
import { evaluate, evaluateAsync, disconnect } from '../src/connection.js';
import { getOhlcv } from '../src/core/data.js';
import { getState, setVisibleRange } from '../src/core/chart.js';
import { status as replayStatus } from '../src/core/replay.js';

const CHART = 'window.TradingViewApi._activeChartWidgetWV.value()';
const OWNER = 'JEAFX v4.1';
const sessionDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', dateStyle: 'short' });

export function closedBars(bars, seconds, replay, now = Date.now() / 1000) {
  // Replay reports the final included second of the last revealed bar.
  const cutoff = replay.is_replay_started ? replay.current_date + 1 : now;
  return bars.filter(bar => bar.time + seconds <= cutoff);
}

export function sessionStart(bars, sessions) {
  const dates = bars.map(bar => sessionDate.format((bar.time + 7 * 3600) * 1000));
  const distinct = [...new Set(dates)];
  const last = bars.at(-1);
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format((last.time + 900) * 1000);
  const partial = clock < '16:00' || clock >= '17:00';
  const first = distinct.at(-(sessions + Number(partial)));
  if (!first) throw Error('Insufficient data for the requested CME sessions.');
  return dates.indexOf(first);
}

const within = (lo, hi, z) => z.zlo >= lo && z.zhi <= hi;
const overlaps = (a, b, c, d) => Math.min(b, d) > Math.max(a, c);
const touches = (bar, z) => bar.high >= z.zlo && bar.low <= z.zhi;
const flip = (price, d) => price * d;
const band = (a, b) => ({ low: Math.min(a, b), high: Math.max(a, b) });

function covered(intervals, low, high) {
  let edge = low;
  for (const {low: a, high: b} of intervals.sort((x, y) => x.low - y.low)) {
    if (a > edge) break;
    edge = Math.max(edge, b);
    if (edge >= high) return true;
  }
  return false;
}

export function efficientRange({ bars, i, mode, guard, tip, chains, defending, pivots }) {
  const { low, high } = band(guard.v, tip.v);
  const relevant = chains.filter(z => z.d === mode && z.first >= guard.i);
  const gaps = relevant.filter(z => z.status !== 'FILLED' && overlaps(low, high, z.remLo, z.remHi));
  const live = defending.filter(z => z.state === 'ACTIVE' || z.state === 'TESTING');
  const spent = relevant.filter(z => z.mitigated !== undefined && z.eligibleWhenTested && within(low, high, z));
  const oriented = v => flip(v, mode);
  const q = z => band(oriented(z.zlo), oriented(z.zhi));
  const leg = band(oriented(low), oriented(high));
  const blocks = [
    ...gaps.map(z => ({ ...band(oriented(z.remLo), oriented(z.remHi)), kind: 'gap' })),
    ...live.map(z => ({ ...q(z), kind: 'defense', zone: z })),
  ].sort((a, b) => b.high - a.high || b.low - a.low);
  const spans = [];
  let top = leg.high;
  let defense;
  for (const block of blocks) {
    if (block.high < top) spans.push({ near: top, far: Math.max(leg.low, block.high), defense });
    if (block.low <= top) {
      top = block.low;
      defense = block.zone;
    }
  }
  if (top > leg.low) spans.push({ near: top, far: leg.low, defense });

  const qualified = [];
  for (const span of spans) {
    const mitigated = spent.filter(z => {
      const bounds = q(z);
      return bounds.low >= span.far && bounds.high <= span.near;
    }).sort((a, b) => q(b).high - q(a).high);
    const local = pivots.filter(p => p.i >= guard.i && p.confirmed <= i && p.d === -mode &&
      oriented(p.v) >= span.far && oriented(p.v) <= span.near)
      .sort((a, b) => oriented(b.v) - oriented(a.v))[0];
    const near = span.defense ? span.near : mitigated.length ? q(mitigated[0]).high : local && oriented(local.v);
    if (near === undefined || near <= span.far) continue;
    const bounds = band(oriented(near), oriented(span.far));
    const { low: a, high: b } = bounds;
    if (gaps.some(z => overlaps(a, b, z.remLo, z.remHi)) ||
        live.some(z => z.state === 'TESTING' && overlaps(a, b, z.zlo, z.zhi))) continue;

    const twoMitigations = mitigated.filter(z => within(a, b, z)).length >= 2;
    // Require full price coverage from later wick revisits. One oversized
    // displacement candle by itself cannot certify a balanced span.
    const revisits = [];
    if (!twoMitigations && b - a >= 0.30 * (high - low)) {
      for (let j = guard.i + 2; j <= i; j++) {
        const current = bars[j];
        if (!overlaps(a, b, current.low, current.high)) continue;
        for (let k = guard.i; k <= j - 2; k++) {
          const prior = bars[k];
          const bottom = Math.max(a, prior.low, current.low);
          const top = Math.min(b, prior.high, current.high);
          if (top > bottom) revisits.push({ low: bottom, high: top });
        }
      }
    }
    if (!twoMitigations && (!(b - a >= 0.30 * (high - low)) || !covered(revisits, a, b))) continue;
    qualified.push({ ...bounds, near: oriented(near), rl: oriented(span.far), defense: span.defense,
      mitigated, qualification: twoMitigations ? 'two mitigated zones' : 'continuous wick revisits' });
  }
  const price = bars[i].close;
  const distance = span => Math.max(span.low - price, price - span.high, 0);
  return qualified.sort((a, b) => distance(a) - distance(b))[0];
}

export function rangeFillSignal(bar, i, direction, range, protectedPrice) {
  if (!range || direction * (bar.close - range.near) <= 0 ||
      direction * (bar.close - protectedPrice) > 0) return 'NONE';
  const secondTap = range.mitigated.some(z => z.secondTap === i && touches(bar, z));
  if (range.defense ? range.defense.failure !== i : !secondTap) return 'NONE';
  const wick = direction === 1 ? bar.high : bar.low;
  return direction * (wick - range.rl) >= 0 ? 'SWEPT' : 'ACTIVATE';
}

function pullbackConfirmed(bars, i, direction) {
  const previous = bars[i - 1], current = bars[i];
  return (direction * (current.close - current.open) < 0 &&
    direction * (previous.close - previous.open) < 0) ||
    (direction === 1 ? current.close < previous.low : current.close > previous.high);
}

export function zoneCausedBos(bars, zone, event) {
  if (event.d !== zone.d || event.i < zone.first - 1) return false;
  // A gap can precede the BOS within the same impulse. A confirmed pullback
  // or a return to the origin separates it from any later structure break.
  for (let i = zone.last + 1; i < event.i; i++) {
    if (pullbackConfirmed(bars, i, zone.d)) return false;
    if (i > zone.last + 1 && (zone.d === 1 ? bars[i].low <= zone.zhi : bars[i].high >= zone.zlo)) {
      return false;
    }
  }
  return true;
}

export function analyze(bars, { start, tick, warmup = 200, seconds = 900, v51 = false }) {
  if (start < warmup || start >= bars.length || !(tick > 0) ||
      bars.some((bar, i) => ![bar.time, bar.open, bar.high, bar.low, bar.close].every(Number.isFinite) ||
        bar.low > Math.min(bar.open, bar.close) || bar.high < Math.max(bar.open, bar.close) ||
        (i > 0 && bar.time <= bars[i - 1].time))) throw Error('Invalid OHLC history, start, or tick size.');
  const first = start - warmup;
  const wick = (i, d) => ({ i, t: bars[i].time, v: d === 1 ? bars[i].high : bars[i].low });
  const ext = (a, b, d) => {
    let point = wick(a, d);
    for (let i = a + 1; i <= b; i++) if (d * (wick(i, d).v - point.v) > 0) point = wick(i, d);
    return point;
  };
  const color = i => Math.sign(bars[i].close - bars[i].open);
  const pull = (i, d) => pullbackConfirmed(bars, i, d);
  const raw = (i, d) => i >= 2 && (d === 1 ? bars[i].low - bars[i - 2].high :
    bars[i - 2].low - bars[i].high) >= tick * (1 - 1e-8);
  const bos = [], marks = [], ranges = [], warnings = [], sweeps = [], chains = [], pivots = [];
  const lastPivot = new Map();
  const snapshots = { zones: new Map(), gaps: new Map() };
  const historyBoxes = { zones: [], gaps: [] };
  let local = 1, candidate = wick(first, local), prevBootstrap;
  let history = [], mode = 0, guard, tip, frozen = false, box, excursion;
  let er, fill, swept, retired = [], trendEvents = [], zones = [], legStart;
  const label = (p, name, confirmed) => marks.push({ ...p, name, confirmed });
  function record(i, d, target, kind) {
    const event = { i, d, target, kind, closeTime: bars[i].end ?? bars[i].time + seconds };
    history = [...history.slice(-2), event];
    bos.push(event);
    return event;
  }
  function begin(d, i, boundary) {
    if (mode !== d) { er = fill = swept = undefined; retired = []; trendEvents = []; }
    mode = d;
    guard = boundary;
    legStart = boundary.i;
    tip = wick(i, d);
    frozen = false;
    label(guard, d === 1 ? 'HL' : 'LH', i);
  }
  function consolidate(a, i) {
    mode = 0;
    excursion = undefined;
    box = { low: ext(a, i, -1), high: ext(a, i, 1), from: i, origin: a };
    er = fill = swept = undefined;
    retired = [];
    trendEvents = [];
  }
  function structure(i) {
    const bar = bars[i];
    if (i < first + 1) return;
    if (i < start && !guard && !box) {
      for (const d of [1, -1]) {
        const p = lastPivot.get(d);
        if (!p || p.broken || d * (bar.close - p.v) <= 0) continue;
        p.broken = true;
        const event = { i, d, target: p };
        if (prevBootstrap?.d === d) {
          begin(d, i, ext(p.i, i, -d));
          history = [prevBootstrap, event];
          trendEvents.push(event);
          break;
        }
        prevBootstrap = event;
      }
      if (!guard && i === start - 1) consolidate(first, i);
      return;
    }
    if (box) {
      const d = bar.close > box.high.v ? 1 : bar.close < box.low.v ? -1 : 0;
      if (!d) {
        if (v51 && excursion) {
          const reentry = wick(i, excursion.d);
          const boundary = excursion.d * (reentry.v - excursion.extreme.v) > 0 ? reentry : excursion.extreme;
          if (excursion.d === 1) box.high = boundary;
          else box.low = boundary;
          excursion = undefined;
        }
        return;
      }
      const origin = pivots.filter(p => p.d === -d && p.confirmed <= i && p.i >= box.origin &&
        p.v >= box.low.v && p.v <= box.high.v).at(-1) ?? (d === 1 ? box.low : box.high);
      let confirmed = false;
      for (let j = origin.i + 2; j <= i; j++) {
        if (raw(j, d)) { confirmed = true; break; }
      }
      if (v51) {
        const boundary = d === 1 ? box.high : box.low;
        if (excursion?.d !== d) excursion = { d, first: i, extreme: wick(i, d) };
        if (d * (wick(i, d).v - excursion.extreme.v) > 0) excursion.extreme = wick(i, d);
        const outsidePivot = pivots.findLast(p => p.d === d && p.i >= excursion.first &&
          p.confirmed < i && d * (p.v - boundary.v) > 0);
        if (!confirmed && outsidePivot && d * (bar.close - outsidePivot.v) > 0) {
          record(excursion.first, d, boundary, 'consolidation boundary break');
          const event = record(i, d, outsidePivot, 'two-BOS consolidation exit');
          ranges.push({ ...box, to: i });
          box = excursion = undefined;
          history = [event];
          begin(d, i, ext(origin.i, i, -d));
          trendEvents.push(event);
          return;
        }
      }
      if (!confirmed) return;
      excursion = undefined;
      const event = record(i, d, d === 1 ? box.high : box.low, 'consolidation exit');
      ranges.push({ ...box, to: i });
      box = undefined;
      history = [event];
      begin(d, i, ext(origin.i, i, -d));
      trendEvents.push(event);
      return;
    }
    if (!mode) return;
    const d = mode;
    if (d * (bar.close - guard.v) < 0) {
      const event = record(i, -d, guard, 'reversal');
      if (history.length === 3 && history[0].d === history[2].d && history[1].d !== history[2].d) {
        consolidate(Math.min(...history.map(e => e.target.i)), i);
      } else {
        begin(-d, i, ext(guard.i, i, d));
        trendEvents.push(event);
      }
      return;
    }
    if (frozen && d * (bar.close - tip.v) > 0) {
      trendEvents.push(record(i, d, tip, 'continuation'));
      begin(d, i, ext(tip.i, i, -d));
      return;
    }
    if (!frozen) {
      if (d * (wick(i, d).v - tip.v) > 0) tip = wick(i, d);
      if (pull(i, d)) { frozen = true; label(tip, d === 1 ? 'HH' : 'LL', i); }
    }
  }
  function registerGap(i, d) {
    const middle = i - 1;
    let z = chains.at(-1);
    if (!z || z.d !== d || z.last !== middle - 1 || color(middle) !== d || color(middle - 1) !== d) {
      const origin = bars[i - 2], impulse = bars[middle];
      z = { d, first: middle, state: 'ACTIVE', status: 'UNFILLED',
        zlo: d === 1 ? Math.min(origin.low, impulse.low) : origin.low,
        zhi: d === 1 ? origin.high : Math.max(origin.high, impulse.high) };
      chains.push(z);
    }
    z.last = middle;
    z.lo = z.remLo = d === 1 ? z.zhi : bars[i].high;
    z.hi = z.remHi = d === 1 ? bars[i].low : z.zlo;
  }
  function eligible(lo, hi, pool, events) {
    const legChains = pool.filter(z => within(lo, hi, z) && z.first >= legStart);
    const candidates = legChains.filter(z => z.state === 'TESTING' || (z.state === 'ACTIVE' && z.status !== 'FILLED'));
    // Mechanical interpretation of dominant displacement: unique largest net
    // chain move, with an originating body at least 25% of the active range.
    const impact = z => z.d * (bars[z.last + 1].close - bars[z.first - 1].close);
    const dominant = legChains.filter(z => impact(z) > 0).sort((a, b) => impact(b) - impact(a));
    const broke = z => events.some(e => v51 ? zoneCausedBos(bars, z, e) :
      e.d === z.d && e.i >= z.first - 1 && e.i <= z.last + 1);
    return candidates.filter(z => broke(z) || (z === dominant[0] &&
      (dominant.length === 1 || impact(z) > impact(dominant[1])) &&
      Math.abs(bars[z.first].close - bars[z.first].open) >= (hi - lo) * 0.25))
      .sort((a, b) => mode * (a.zlo - b.zlo));
  }
  function trackBoxes(i, kind, items) {
    const tracked = snapshots[kind];
    for (const [z, box] of tracked) {
      if (items.includes(z)) continue;
      historyBoxes[kind].push({ ...box, until: i });
      tracked.delete(z);
    }
    for (const z of items) {
      const existing = tracked.get(z);
      if (existing) {
        // A chain can grow until the next middle candle breaks the sequence.
        // Keep the full original gap for review, while the active box shrinks.
        if (kind === 'gaps' && existing.last < z.last) {
          Object.assign(existing, { low: z.lo, high: z.hi, last: z.last });
        }
        continue;
      }
      tracked.set(z, {
        d: z.d, first: Math.max(start, kind === 'zones' ? z.first - 1 : z.first),
        last: z.last, low: kind === 'zones' ? z.zlo : z.lo, high: kind === 'zones' ? z.zhi : z.hi,
      });
    }
  }
  function visibleGaps(low, high) {
    return chains.filter(z => z.status !== 'FILLED' && z.d === mode &&
      z.first >= legStart && z.remLo >= low && z.remHi <= high);
  }
  function updateZones(i, eligibleBefore) {
    const bar = bars[i];
    const available = chains.filter(z => z.last + 2 <= i && (z.status !== 'FILLED' ||
      z.state === 'TESTING' || z.state === 'ACTIVE' ||
      (z.eligibleWhenTested && z.mitigated !== undefined && z.secondTap === undefined && z.d === mode)));
    for (const z of available) {
      if (z.status !== 'FILLED') {
        if (z.d === 1) z.remHi = Math.min(z.remHi, bar.low);
        else z.remLo = Math.max(z.remLo, bar.high);
        z.status = z.remHi <= z.remLo ? 'FILLED' :
          z.remHi < z.hi || z.remLo > z.lo ? 'PARTIALLY_FILLED' : 'UNFILLED';
      }
      if (z.state === 'FAILED') continue;
      if (z.mitigated !== undefined && z.secondTap === undefined && touches(bar, z) && z.eligibleWhenTested &&
          z.d === mode && z.first >= legStart) {
        z.secondTap = i;
        if (i >= start) warnings.push({ i, price: z.d === 1 ? z.zhi : z.zlo });
      }
      if (z.d === 1 ? bar.close < z.zlo : bar.close > z.zhi) {
        z.state = 'FAILED';
        z.failure = i;
        continue;
      }
      if (z.state === 'ACTIVE' && z.status === 'FILLED' && touches(bar, z)) {
        z.state = 'TESTING';
        z.tap = i;
        z.eligibleWhenTested = eligibleBefore.includes(z);
        z.reaction = 0;
        continue;
      }
      if (z.state !== 'TESTING') continue;
      z.reaction = (z.d === 1 ? bar.close > z.zhi : bar.close < z.zlo) ? z.reaction + 1 : 0;
      const pivot = pivots.at(-1);
      if (z.reaction >= 2 || (pivot?.confirmed === i && pivot.d === z.d && pivot.i > z.tap &&
        (z.d === 1 ? pivot.v > z.zhi : pivot.v < z.zlo))) {
        z.state = 'MITIGATED';
        z.mitigated = i;
      }
    }
  }
  function updateFill(i, previous, previousTip, erased) {
    if (!mode || (erased && !fill)) return;
    const bar = bars[i];
    const d = -mode;
    if (!fill && rangeFillSignal(bar, i, d, previous, guard.v) !== 'NONE') {
      fill = { d, range: previous, trigger: i };
    }
    if (!fill) return;
    if (d * (wick(i, d).v - fill.range.rl) >= 0) {
      swept = { i, price: fill.range.rl };
      sweeps.push(swept);
      retired.push(fill.range);
      er = fill = undefined;
      return;
    }
    fill.zone ??= chains.find(z => z.d === d && z.first - 1 <= fill.trigger && z.last + 1 >= fill.trigger &&
      (z.state === 'ACTIVE' || z.state === 'TESTING'));
    if (fill.zone?.state === 'FAILED' || (previousTip && d * (bar.close - previousTip.v) < 0)) {
      retired.push(fill.range);
      er = fill = undefined;
    }
  }

  for (let i = 2; i < bars.length; i++) {
    const previous = er, oldMode = mode, previousZones = zones;
    const previousTip = tip;
    for (const d of [1, -1]) if (raw(i, d)) registerGap(i, d);
    if (i >= first) {
      if (local * (wick(i, local).v - candidate.v) > 0) candidate = wick(i, local);
      if (pull(i, local)) {
        const p = { ...candidate, d: local, confirmed: i };
        pivots.push(p);
        lastPivot.set(local, p);
        local *= -1;
        candidate = wick(i, local);
      }
      structure(i);
    }
    updateZones(i, previousZones);
    if (!mode) {
      zones = [];
      if (i >= start) {
        trackBoxes(i, 'zones', []);
        trackBoxes(i, 'gaps', []);
      }
      continue;
    }
    const { low, high } = band(guard.v, tip.v);
    zones = eligible(low, high, chains.filter(z => z.d === mode), trendEvents);
    const invalidated = oldMode !== mode || (previousTip && previousTip !== tip && !frozen && previous?.defense &&
      !within(low, high, previous.defense));
    updateFill(i, previous, previousTip, invalidated);
    if (fill) zones = zones.filter(z => !overlaps(fill.range.low, fill.range.high, z.zlo, z.zhi));
    const available = chains.filter(z => !retired.some(r => z.mitigated !== undefined &&
      r.mitigated.includes(z)));
    const current = efficientRange({ bars, i, mode, guard, tip, chains: available, defending: zones, pivots });
    er = fill?.range ?? (current && !retired.some(r => r.near === current.near && r.rl === current.rl) ? current : undefined);
    if (i >= start) {
      const counter = fill?.zone;
      const gapItems = visibleGaps(low, high);
      if (counter && counter.status !== 'FILLED') gapItems.push(counter);
      const zoneItems = counter && ['ACTIVE', 'TESTING'].includes(counter.state) ? [...zones, counter] : zones;
      trackBoxes(i, 'zones', zoneItems);
      trackBoxes(i, 'gaps', gapItems);
    }
  }

  const range = mode ? band(guard.v, tip.v) : { low: box.low.v, high: box.high.v };
  const open = chains.filter(z => z.status !== 'FILLED');
  const price = bars.at(-1).close;
  const target = mode ? open.filter(z => z.d === -mode && z.state === 'ACTIVE' && z.last + 1 < guard.i &&
    (mode === 1 ? z.remLo > price : z.remHi < price))
    .sort((a, b) => mode === 1 ? a.remLo - b.remLo : b.remHi - a.remHi).slice(0, 2) : [];
  const trendGaps = mode ? visibleGaps(range.low, range.high) : [];
  return { start, tick, seconds, v51, mode, range, guard, tip, frozen, box, bos, marks, ranges,
    warnings, sweeps, er, fill, swept, zones, trendGaps, target, open, legStart, chains, historyBoxes };
}

function isPrimaryWatch(bars, state, zone) {
  const aligned = state.chains.filter(z => z.d === zone.d && z.first >= state.legStart &&
    within(state.range.low, state.range.high, z) && (z.state === 'ACTIVE' || z.state === 'TESTING'));
  const byDepth = aligned.sort((a, b) => zone.d === 1 ? a.zlo - b.zlo : b.zhi - a.zhi);
  const extreme = byDepth[0];
  if (!extreme || extreme === zone || byDepth[1] !== zone || extreme.hi - extreme.lo > state.tick) return false;
  // A tiny gap is one tick here. The pause needs at least two overlapping
  // candles, and the next departure needs a body at least twice as large.
  const pause = bars.slice(extreme.last + 2, zone.first);
  const body = bar => Math.abs(bar.close - bar.open);
  const extremeBody = body(bars[extreme.first]);
  const displacement = bars.slice(zone.first, zone.last + 1);
  return pause.length >= 2 && pause.every((bar, i) => body(bar) <= Math.max(extremeBody, state.tick) &&
    (i === 0 || overlaps(bar.low, bar.high, pause[i - 1].low, pause[i - 1].high))) &&
    displacement.some(bar => body(bar) >= 2 * Math.max(extremeBody, state.tick)) &&
    state.bos.some(e => state.v51 ? zoneCausedBos(bars, zone, e) :
      e.d === zone.d && e.i >= zone.first - 1 && e.i <= zone.last + 1);
}

function zoneSummary(bars, s, z, index) {
  const classification = index === 0 ? 'EXTREME' : 'MIDDLE';
  const inducement = index > 0 && s.zones.slice(0, index).some(deeper => {
    const between = band(z.d === 1 ? deeper.zhi : z.zhi, z.d === 1 ? z.zlo : deeper.zlo);
    const createdBos = s.bos.some(e => s.v51 ? zoneCausedBos(bars, deeper, e) :
      e.d === z.d && e.i >= deeper.first - 1 && e.i <= deeper.last + 1);
    return createdBos && s.trendGaps.some(g => overlaps(between.low, between.high, g.remLo, g.remHi));
  });
  const departure = bars.slice(z.first, z.last + 1);
  const returns = z.tap === undefined ? [] : bars.slice(z.last + 2, z.tap + 1);
  const body = bar => Math.abs(bar.close - bar.open);
  const fast = departure.length <= 3 && departure.some(bar => body(bar) >= 0.65 * (bar.high - bar.low));
  const slow = returns.length >= 3 &&
    returns.every(bar => body(bar) <= 0.5 * (bar.high - bar.low)) &&
    returns.slice(1).every((bar, i) => overlaps(bar.low, bar.high, returns[i].low, returns[i].high));
  const primary = isPrimaryWatch(bars, s, z);
  const stop = stopBound(s, z, classification === 'MIDDLE' || primary ? s.guard.v : undefined);
  return { low: z.zlo, high: z.zhi, state: z.state, classification, inducement, primary,
    entry: index === 0 ? 'LIMIT_OR_CONFIRM' : 'CONFIRM_ONLY',
    momentum: z.tap === undefined ? 'AWAITING_RETURN' : fast && slow ? 'HIGH_MOMENTUM_QUALITY' : 'UNSCORED',
    firstSafeStopTick: stop };
}

function stopBound(s, z, boundary = z.d === 1 ? z.zlo : z.zhi) {
  let price = boundary - z.d * s.tick;
  const gaps = [...s.open].sort((a, b) => z.d * (b.remHi - a.remHi));
  for (const g of gaps) {
    if (price < g.remLo || price > g.remHi) continue;
    price = (z.d === 1 ? g.remLo : g.remHi) - z.d * s.tick;
  }
  return Number(price.toPrecision(12));
}

export function drawingPlan(bars, s, { history = true, tier, active = false, confirmationFirst = false } = {}) {
  const end = bars.at(-1).time;
  const shapes = [];
  const at = i => bars[i].time;
  const point = (time, price) => ({ time, price });
  const add = (shape, label, points, overrides) => {
    shapes.push({ shape, label: tier && label ? `[${tier}] ${label}` : label, points,
      overrides: { ...overrides, title: tier ? `JEAFX v5.1 [${tier}]` : OWNER } });
  };
  const rect = (from, to, bounds, label, color, opacity, linestyle = 0) => {
    add('rectangle', label, [point(from, bounds.high), point(to, bounds.low)], {
      color, backgroundColor: color, fillBackground: true, transparency: 100 - opacity,
      linewidth: 1, linestyle, textColor: color, fontSize: 11, bold: true,
      horzLabelsAlign: 'center', vertLabelsAlign: 'middle',
    });
  };
  const line = (type, label, points, color, style = 0, width = 1) => add(type, label, points, {
    linecolor: color, textcolor: color, linewidth: width, linestyle: style, fontsize: 11,
    horzLabelsAlign: 'center', vertLabelsAlign: 'middle',
  });
  const text = (label, p, color) => add('text', label, [p],
    { color, fontsize: 11, bold: true, fillBackground: false, drawBorder: false });
  const start = at(s.start);
  for (const b of [...(active ? [] : s.ranges.filter(r => r.to >= s.start)), ...(s.box ? [s.box] : [])]) {
    rect(Math.max(start, at(b.from)), Math.min(end + s.seconds, b.to === undefined ? end : at(b.to) + s.seconds),
      { low: b.low.v, high: b.high.v }, 'NO TRADE - CONSOLIDATION', '#c6a13a', 8, 2);
  }
  if (history) {
    for (const box of s.historyBoxes.gaps) {
      const label = box.until - box.first >= 16 ? 'IMB [HIST]' : '';
      rect(at(box.first), at(box.until) + s.seconds, box, label, '#99a5bb', 9, 2);
    }
    for (const box of s.historyBoxes.zones) {
      const label = box.until - box.first >= 18 ? (box.d === 1 ? 'DEMAND [HIST]' : 'SUPPLY [HIST]') : '';
      rect(at(box.first), at(box.until) + s.seconds, box, label, box.d === 1 ? '#32aa8d' : '#e45462', 15);
    }
  }
  for (const a of s.target) rect(at(a.first), end, { low: a.remLo, high: a.remHi }, 'TARGET_IMB', '#4788d9', 15, 2);
  const fillGap = s.fill?.zone;
  const gaps = fillGap && fillGap.status !== 'FILLED' ? [...s.trendGaps, fillGap] : s.trendGaps;
  for (const a of gaps) {
    rect(at(a.first), end + s.seconds, { low: a.remLo, high: a.remHi }, 'IMB (OPEN)', '#a0a7b5', 15, 2);
    if (a.remHi - a.remLo <= 2 * s.tick) {
      const calloutStart = at(Math.max(s.start, a.first - 33));
      line('trend_line', `IMB (OPEN)  ${a.remLo.toFixed(2)}–${a.remHi.toFixed(2)}`,
        [point(calloutStart, a.remHi), point(at(a.first), a.remHi)], '#b1c5e1', 2);
    }
  }
  const eligible = s.zones.map((z, i) => {
    const result = zoneSummary(bars, s, z, i);
    if (confirmationFirst || z.state !== 'ACTIVE') result.entry = 'CONFIRM_ONLY';
    return result;
  });
  s.zones.forEach((z, i) => {
    const meta = eligible[i];
    const dir = z.d === 1 ? 'DEMAND' : 'SUPPLY';
    const tag = i === 0 ? (meta.entry === 'CONFIRM_ONLY' ? 'EXTREME - CONFIRM ONLY' : 'EXTREME - CONFIRM/LIMIT') :
      'MIDDLE - CONFIRM ONLY';
    rect(at(z.first - 1), end + s.seconds, { low: z.zlo, high: z.zhi },
      `${dir} [${tag}]${meta.inducement ? ' [INDUCEMENT RISK]' : ''}${meta.primary ? ' [PRIMARY_WATCH]' : ''}${z.state === 'TESTING' ? ' [TESTING]' : ''}`,
      z.d === 1 ? '#32aa8d' : '#e45462', 20);
  });
  if (s.er) {
    const rangeStart = Math.max(start, at(s.legStart));
    rect(rangeStart, end + s.seconds, s.er, 'EFFICIENT RANGE (NO FOOTING)', '#aa83f2', 10, 2);
    line('trend_line', 'RL (RANGE LIQUIDITY TARGET)', [point(rangeStart, s.er.rl), point(end + s.seconds, s.er.rl)],
      '#aa83f2', 2, 3);
  }
  const counter = s.fill?.zone;
  if (counter && ['ACTIVE', 'TESTING'].includes(counter.state)) {
    const label = (counter.d === 1 ? 'DEMAND' : 'SUPPLY') + ' [ER-FILL -> TARGET RL]';
    rect(at(counter.first - 1), end + s.seconds, { low: counter.zlo, high: counter.zhi },
      label, counter.d === 1 ? '#31c8be' : '#ee7358', 15);
  }
  if (s.guard && s.mode) {
    line('horizontal_ray', s.mode === 1 ? (tier ? 'STRONG_LOW (PROTECTED)' : 'PROTECTED HL') :
        (tier ? 'STRONG_HIGH (PROTECTED)' : 'PROTECTED LH'),
      [point(s.guard.t, s.guard.v)], s.mode === 1 ? '#32aa8d' : '#e45462', 1, 2);
  }
  if (tier && s.mode && s.frozen) line('horizontal_ray', s.mode === 1 ? 'WEAK_HIGH (TARGET)' : 'WEAK_LOW (TARGET)',
    [point(s.tip.t, s.tip.v)], '#7d9fc7', 2, 2);
  for (const b of s.bos.filter(b => !active && b.i >= s.start)) {
    line('trend_line', 'BOS', [point(b.target.t, b.target.v), point(b.closeTime, b.target.v)],
      b.d === 1 ? '#32aa8d' : '#e45462');
  }
  const placed = new Map();
  for (const m of s.marks.filter(m => !active && m.confirmed >= s.start)) {
    const key = `${m.t}:${m.v}:${m.name[1]}`;
    if (!placed.has(key)) placed.set(key, { ...m, names: new Set() });
    placed.get(key).names.add(m.name);
  }
  for (const m of placed.values()) {
    const high = m.name[1] === 'H';
    text([...m.names].join(' / '), point(m.t, m.v + s.tick * (high ? 8 : -8)), high ? '#e49a88' : '#57c2b2');
  }
  for (const w of active ? [] : s.warnings) text('2ND_TAP_WEAKNESS (DO NOT TRADE WITH TREND)', point(at(w.i), w.price), '#e5b86d');
  for (const w of s.sweeps.filter(w => !active && w.i >= s.start)) {
    text('RL SWEPT — WATCH ORIGINAL BIAS REVERSAL', point(at(w.i), w.price), '#aa83f2');
  }

  const summary = {
    version: '4.1', phase: s.mode === 1 ? 'UPTREND' : s.mode === -1 ? 'DOWNTREND' : 'CONSOLIDATION',
    from: start, lastClosedBar: end, lastClose: bars.at(-1).close,
    range: s.range, impulseExtremeFrozen: s.mode ? s.frozen : null, flipLevel: s.mode ? s.guard.v : null,
    eligible, openImbalances: s.trendGaps.map(g => [g.remLo, g.remHi]), targets: s.target.map(g => [g.remLo, g.remHi]),
    efficientRange: s.er ? { low: s.er.low, high: s.er.high, rl: s.er.rl, qualification: s.er.qualification } : null,
    fill: s.fill ? (s.fill.d === 1 ? 'BULLISH_RANGE_FILL' : 'BEARISH_RANGE_FILL') :
      s.swept ? 'RL_SWEPT_WATCH_REVERSAL' : 'INACTIVE',
    fillZone: counter && ['ACTIVE', 'TESTING'].includes(counter.state) ?
      { low: counter.zlo, high: counter.zhi, state: counter.state, firstSafeStopTick: stopBound(s, counter) } : null,
    requiresLowerTimeframe: !!s.fill && !counter,
    bosCount: s.bos.filter(b => b.i >= s.start).length,
    consolidationCount: s.ranges.filter(r => r.to >= s.start).length + Number(!!s.box),
    historicalZones: history ? {
      demand: s.historyBoxes.zones.filter(x => x.d === 1).length,
      supply: s.historyBoxes.zones.filter(x => x.d === -1).length,
    } : undefined,
    historicalImbalances: history ? s.historyBoxes.gaps.length : undefined,
    secondTapCount: s.warnings.length, rangeSweepCount: s.sweeps.filter(w => w.i >= s.start).length,
  };
  return { shapes, summary };
}

export async function chartSignature() {
  return evaluate(`(() => {
    const chart = ${CHART};
    const series = chart.chartModel().mainSeries();
    const b = series.bars();
    const info = series.symbolInfo();
    return { symbol: chart.symbol(), interval: chart.resolution(), last: b.valueAt(b.lastIndex())?.[0],
      tick: info.minmov / info.pricescale };
  })()`);
}

export async function render(shapes, signature, owners = [OWNER]) {
  return evaluateAsync(`(async () => {
    const chart = ${CHART};
    const model = chart.chartModel();
    const series = model.mainSeries();
    const expected = ${JSON.stringify(signature)};
    const owners = ${JSON.stringify(owners)};
    const plans = ${JSON.stringify(shapes)};
    const bars = series.bars();
    const getOwner = id => model.dataSourceForId(id)?.properties().child('title');
    const readOwner = id => getOwner(id)?.value();
    const previous = chart.getAllShapes().map(s => s.id).filter(id => owners.includes(readOwner(id)));
    const created = [];
    const isSame = () => chart === ${CHART} && chart.symbol() === expected.symbol &&
      chart.resolution() === expected.interval && bars.valueAt(bars.lastIndex())?.[0] === expected.last;
    try {
      for (const plan of plans) {
        if (!isSame()) throw Error('Chart changed during markup.');
        const options = { shape: plan.shape, text: plan.label, overrides: plan.overrides };
        const id = plan.points.length === 1 ? await chart.createShape(plan.points[0], options) :
          await chart.createMultipointShape(plan.points, options);
        if (!id) throw Error('TradingView did not return a drawing ID.');
        created.push(id);
        const shape = chart.getShapeById(id);
        const actual = shape.getPoints();
        const properties = shape.getProperties();
        if (actual.length !== plan.points.length || actual.some((p, i) =>
          p.time !== plan.points[i].time || Math.abs(p.price - plan.points[i].price) > 1e-8) ||
          properties.visible === false || properties.text !== plan.label || readOwner(id) !== plan.overrides.title) {
          throw Error('Drawing verification failed for ' + plan.label + ' ' + id + ' ' +
            JSON.stringify({actual, owner: readOwner(id), text: properties.text, expected: plan.points}));
        }
      }
      if (!isSame()) throw Error('Chart changed before verification.');
    } catch (error) {
      for (const id of created) chart.removeEntity(id);
      throw error;
    }
    for (const id of previous) chart.removeEntity(id);
    return { added: created.length, replaced: previous.length };
  })()`);
}

async function run() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('Usage: node scripts/jeafx-v41.mjs [--preview] [--active-only] [--sessions 5|6]\n' +
      'Uses the active 15-minute CME TradingView Desktop chart. --preview computes without drawing. --active-only hides historical boxes.');
    return;
  }
  const sessionArg = args.indexOf('--sessions');
  const sessions = sessionArg < 0 ? 6 : Number(args[sessionArg + 1]);
  if (![5, 6].includes(sessions)) throw Error('Choose five or six prior CME sessions.');
  const chart = await getState();
  const [replay, signature] = await Promise.all([replayStatus(), chartSignature()]);
  if (!/^CME(?:_MINI)?:/.test(chart.symbol) || chart.resolution !== '15') {
    throw Error('Select a CME symbol on the 15-minute chart first.');
  }
  if (replay.is_autoplay_started) throw Error('Pause replay before running markup.');
  const source = (await getOhlcv({ count: 2500, summary: false })).bars;
  const bars = closedBars(source, 900, replay);
  const last = bars.at(-1);
  if (!last) throw Error('No closed candle is available.');
  const start = sessionStart(bars, sessions);
  const state = analyze(bars, { start, tick: signature.tick });
  const { shapes, summary } = drawingPlan(bars, state, { history: !args.includes('--active-only') });
  const same = await chartSignature();
  const currentReplay = await replayStatus();
  if (JSON.stringify(same) !== JSON.stringify(signature) ||
      currentReplay.current_date !== replay.current_date || currentReplay.is_replay_started !== replay.is_replay_started) {
    throw Error('Chart or replay moved during the analysis. Run again from the intended cutoff.');
  }
  if (args.includes('--preview')) {
    console.log(JSON.stringify({ ...summary, drawingsPlanned: shapes.length }, null, 2));
    return;
  }
  const receipt = await render(shapes, signature);
  await setVisibleRange({ from: summary.from, to: last.time + 900 });
  console.log(JSON.stringify({ ...summary, drawings: receipt }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await run(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
  finally { await disconnect(); }
}
