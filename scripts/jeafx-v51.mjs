import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { disconnect } from '../src/connection.js';
import { getState, getVisibleRange, setTimeframe, setVisibleRange } from '../src/core/chart.js';
import { getOhlcv } from '../src/core/data.js';
import { status as replayStatus } from '../src/core/replay.js';
import { analyze, chartSignature, drawingPlan, render, sessionStart, zoneCausedBos } from './jeafx-v41.mjs';

const eastern = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const london = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const tradingDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', dateStyle: 'short' });
const londonDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', dateStyle: 'short' });
const clock = (t, format = eastern) => {
  const [h, m] = format.format(t * 1000).split(':').map(Number);
  return h * 60 + m;
};
const phase = mode => mode === 1 ? 'UPTREND' : mode === -1 ? 'DOWNTREND' : 'CONSOLIDATION';
const directionName = d => d === 1 ? 'LONG' : 'SHORT';

export function finalized(bars, seconds, cutoff, mode) {
  return bars.map((bar, i) => {
    const nominal = bar.time + seconds;
    const next = bars[i + 1]?.time ?? Infinity;
    const minute = clock(bar.time);
    const settlement = bar.time + ((1020 - minute + 1440) % 1440 || 1440) * 60;
    return { ...bar, end: Math.min(nominal, next, mode === 'FUTURES_US_INDEX' ? settlement : Infinity) };
  }).filter(bar => bar.end <= cutoff);
}

function windows(mode, time) {
  const isFx = mode === 'FOREX_MAJORS';
  const minute = clock(time, isFx ? london : eastern);
  if (isFx) {
    if (minute >= 60 && minute < 420) return { name: 'ASIA_RANGE', build: true };
    if (minute >= 420 && minute < 480) return { name: 'PRE_LONDON', open: false };
    if (minute >= 480 && minute < 720) return { name: 'LONDON', open: true };
    if (minute >= 780 && minute < 1020) return { name: 'NY', open: true };
    return { name: 'DEAD_ZONE', open: false };
  }
  if (minute < 570 || minute >= 1080) return { name: 'OVERNIGHT_RANGE', build: true };
  if (minute < 585) return { name: 'OPENING_SWEEP_WINDOW', open: true };
  if (minute < 720) return { name: 'NY_MORNING', open: true };
  return { name: 'DEAD_ZONE', open: false };
}

export function sessionStates(bars, observations, mode, cutoff) {
  const fx = mode === 'FOREX_MAJORS';
  const determineKey = time => fx ? londonDay.format(time * 1000) : tradingDay.format((time + 6 * 3600) * 1000);
  const days = new Map();
  const getDay = t => {
    const key = determineKey(t);
    if (!days.has(key)) days.set(key, { key, state: 'RANGE_UNSWEPT', events: [], windows: [] });
    return days.get(key);
  };
  for (const b of bars) {
    const day = getDay(b.time);
    const window = windows(mode, b.time);
    if (window.build) {
      day.from ??= b.time;
      day.lock = b.end;
      if (b.high > (day.high ?? -Infinity)) { day.high = b.high; day.highTime = b.time; }
      if (b.low < (day.low ?? Infinity)) { day.low = b.low; day.lowTime = b.time; }
    }
    if (window.open) {
      const last = day.windows.at(-1);
      if (last?.to === b.time) last.to = b.end;
      else day.windows.push({ from: b.time, to: b.end });
    }
    day.end = b.end;
  }
  const transition = (day, state, b, price) => {
    day.state = state;
    day.events.push({ state, time: b.time, price });
  };
  for (const b of observations) {
    const day = days.get(determineKey(b.time));
    if (!day?.lock || day.lock > b.time || windows(mode, b.time).build ||
        day.state === 'RANGE_LIQUIDITY_EXHAUSTED') continue;
    const crossedHigh = b.high > day.high, crossedLow = b.low < day.low;
    day.tookHigh ||= crossedHigh;
    day.tookLow ||= crossedLow;
    if ((day.tookHigh && day.tookLow) ||
        (day.state === 'SWEEP_HIGH_ACTIVE' && b.low <= day.low) ||
        (day.state === 'SWEEP_LOW_ACTIVE' && b.high >= day.high)) {
      transition(day, 'RANGE_LIQUIDITY_EXHAUSTED', b, day.state === 'SWEEP_HIGH_ACTIVE' ? day.low : day.high);
      continue;
    }
    if (day.state === 'SWEEP_HIGH_ACTIVE' || day.state === 'SWEEP_LOW_ACTIVE') {
      const d = day.state === 'SWEEP_HIGH_ACTIVE' ? 1 : -1;
      if (d * (b.close - day.sweep) > 0) {
        transition(day, d === 1 ? 'BREAKOUT_CONTINUATION_UP' : 'BREAKOUT_CONTINUATION_DOWN', b, day.sweep);
      }
      continue;
    }
    if (day.state.startsWith('BREAKOUT')) continue;
    const dir = crossedHigh || day.excursion?.d === 1 ? 1 : crossedLow || day.excursion?.d === -1 ? -1 : 0;
    if (!dir) continue;
    const edge = dir === 1 ? day.high : day.low;
    const wick = dir === 1 ? b.high : b.low;
    day.excursion ??= { d: dir, extreme: wick, from: b.time };
    if (dir * (wick - day.excursion.extreme) > 0) day.excursion.extreme = wick;
    const outsideBos = b.events?.some(e => e.kind === 'continuation' && e.d === dir && dir * (e.close - edge) > 0);
    if (outsideBos) {
      transition(day, dir === 1 ? 'BREAKOUT_CONTINUATION_UP' : 'BREAKOUT_CONTINUATION_DOWN', b, day.excursion.extreme);
      continue;
    }
    const oppositeBos = b.events?.some(e => e.tier === 'LTF' && e.d === -dir && e.pivot >= day.excursion.from);
    if (dir * (b.close - edge) < 0 || oppositeBos) {
      day.sweep = day.excursion.extreme;
      transition(day, dir === 1 ? 'SWEEP_HIGH_ACTIVE' : 'SWEEP_LOW_ACTIVE', b, day.sweep);
      day.excursion = undefined;
    }
  }
  const current = days.get(determineKey(cutoff));
  const window = windows(mode, cutoff);
  return {
    days: [...days.values()], current, window: window.name, volumeOpen: !!window.open,
    rangeLocked: !!current?.lock && !window.build && cutoff >= current.lock,
  };
}

function calendarAt(calendar, cutoff, ltf, mtf, mode) {
  const events = calendar?.events ?? [];
  const latest = events.filter(e => e.time <= cutoff).at(-1);
  const blackout = events.filter(e => Math.abs(cutoff - e.time) <= 300);
  const dateFormat = mode === 'FOREX_MAJORS' ? londonDay : tradingDay;
  const covered = calendar?.coveredDates?.includes(dateFormat.format(cutoff * 1000)) ?? false;
  const spikes = events.flatMap(e => {
    const bar = mtf.find(b => e.time >= b.time && e.time < b.end);
    return bar ? [{ ...e, low: bar.low, high: bar.high, bar: bar.time }] : [];
  });
  const postNewsConfirmed = !latest || ltf.state.bos.some(e => e.closeTime > latest.time + 300 &&
    ltf.bars[e.i].time >= latest.time + 300);
  return { blackout, covered, spikes, postNewsConfirmed };
}

function trendZones(state, d, price) {
  return state.zones.map((z, i) => ({ z, i, price: d === 1 ? z.zlo : z.zhi }))
    .filter(item => d * (item.price - price) > 0);
}
const nearest = (values, dir, price) => values.filter(v => Number.isFinite(v) && dir * (v - price) > 0)
  .sort((a, b) => dir * (a - b))[0];

export function alignment({ macro, htf, mtf, ltf, gate, style, session }) {
  const h = htf.state, m = mtf.state, l = ltf.state, price = ltf.bars.at(-1).close;
  const macros = macro?.state;
  const d = m.mode;
  const lastMtfFlip = m.bos.findLast(e => e.kind === 'reversal' && e.d === d)?.closeTime ?? -Infinity;
  const htfTesting = h.zones.some(z => z.state === 'TESTING') ||
    h.chains.some(z => z.d === h.mode && z.first >= h.legStart && z.state === 'MITIGATED' &&
      z.eligibleWhenTested && htf.bars[z.tap].end >= lastMtfFlip);
  const counter = h.mode !== d && !!h.mode && !!d;
  const status = !d ? 'MTF_CONSOLIDATION_BLOCK' : !h.mode ? 'HTF_CONSOLIDATION_CAUTION' :
    !counter ? 'PRO_TREND_ALIGNED' : htfTesting ? 'WATCH_MTF_REALIGNMENT' : 'COUNTER_TREND_PULLBACK';
  const flags = [];
  if (macros?.mode && h.mode && macros.mode !== h.mode) flags.push('MACRO_PULLBACK_CAUTION');
  const tp1 = m.frozen && d ? m.tip.v : undefined;
  const htfTarget = h.frozen && h.mode === d ? h.tip.v : undefined;
  const htfMagnet = h.target[0] && h.mode === d ? (d === 1 ? h.target[0].remLo : h.target[0].remHi) : undefined;
  const macroWall = d && macros && nearest([
    ...macros.zones.filter(z => z.d === -d && z.state === 'ACTIVE').map(z => d === 1 ? z.zlo : z.zhi),
    ...macros.target.filter(z => z.d === -d).map(z => d === 1 ? z.remLo : z.remHi),
  ], d, price);
  let tp2 = htfTarget ?? htfMagnet;
  if (macroWall && (!Number.isFinite(tp2) || d * (macroWall - tp2) < 0)) {
    flags.push('MACRO_WALL_WARNING');
    if (Number.isFinite(tp2)) tp2 = macroWall;
  }
  if (flags.includes('MACRO_PULLBACK_CAUTION')) tp2 = undefined;
  const parentLimit = trendZones(h, d, price).sort((a, b) => d * (a.price - b.price))[0]?.price;
  const parentRangeEdge = h.er?.near;
  const counterCap = nearest([tp1, parentLimit, parentRangeEdge], d, price);
  const room = nearest([parentLimit, parentRangeEdge], d, price);
  const parent = m.zones.find(z => z.state === 'TESTING');
  const confirmedParentTap = parent && mtf.bars[parent.tap].end;
  const childBos = parent && l.bos.findLast(e => e.d === d && e.kind === 'reversal' &&
    e.closeTime >= confirmedParentTap);
  const childZone = childBos && l.zones.find(z => zoneCausedBos(ltf.bars, z, childBos));
  const confirmedRetest = childZone?.state === 'TESTING' && ltf.bars[childZone.tap].end > childBos.closeTime;
  const structuralPermission = status === 'PRO_TREND_ALIGNED' ||
    (status === 'COUNTER_TREND_PULLBACK' && Number.isFinite(room) && Number.isFinite(counterCap));
  const direct = style === 'EXTREME_LIMIT_ALLOWED' && status === 'PRO_TREND_ALIGNED' && m.zones[0]?.state === 'ACTIVE';
  const htfLimit = style === 'EXTREME_LIMIT_ALLOWED' && gate.green && counter && !htfTesting &&
    h.zones[0]?.state === 'ACTIVE' && (!macros || macros.mode !== 0) ? h.zones[0] : undefined;
  const setupReady = !!(gate.green && structuralPermission && m.frozen && (confirmedRetest || direct));
  const sweepTarget = session.current?.state === (d === 1 ? 'SWEEP_LOW_ACTIVE' : 'SWEEP_HIGH_ACTIVE') ?
    (d === 1 ? session.current.high : session.current.low) : undefined;
  const rangeFill = m.fill && m.fill.d === h.mode && !htfTesting && m.fill.zone;
  const rangeParentTap = rangeFill?.tap !== undefined ? mtf.bars[rangeFill.tap]?.end : undefined;
  const rangeChildBos = rangeParentTap && l.bos.findLast(e => e.d === m.fill.d && e.kind === 'reversal' &&
    e.closeTime >= rangeParentTap);
  const rangeChild = rangeChildBos && l.zones.find(z => zoneCausedBos(ltf.bars, z, rangeChildBos) && z.state === 'TESTING' && ltf.bars[z.tap].end > rangeChildBos.closeTime);
  const erReady = !!(gate.green && rangeChild && d && h.mode && m.fill);
  return {
    status, flags, action: setupReady ? directionName(d) : erReady ? directionName(m.fill.d) : 'STAND_ASIDE',
    confirmation: !m.frozen ? 'WAIT_MTF_EXTREME_FREEZE' : !parent ? 'WAIT_MTF_ZONE_TAP' :
      !childBos ? 'WAIT_LTF_BOS' : !confirmedRetest ? 'WAIT_FRESH_LTF_ZONE_RETEST' : 'LTF_RETEST_CONFIRMED',
    childBos: childBos?.closeTime ?? null,
    htfExtremeLimit: htfLimit ? { direction: directionName(h.mode), low: htfLimit.zlo, high: htfLimit.zhi,
      stopOutside: h.guard.v } : null,
    targets: { tp1: erReady ? m.fill.range.rl :
      status === 'COUNTER_TREND_PULLBACK' ? counterCap ?? null : nearest([tp1, sweepTarget, macroWall], d, price) ?? null,
    tp2: erReady || counter ? null : tp2 ?? null },
    erReady,
  };
}

function sessionPlans(session, news, bars, cutoff, mode) {
  const labelOwner = 'JEAFX v5.1 [SESSION]';
  const shapes = [];
  const p = (time, price) => ({ time, price });
  const add = (shape, label, points, overrides) =>
    shapes.push({ shape, label, points, overrides: { ...overrides, title: labelOwner } });
  const line = (label, a, b, color, price) => add(b ? 'trend_line' : 'horizontal_ray', label,
    b ? [p(a, price), p(b, price)] : [p(a, price)],
    { linecolor: color, textcolor: color, linewidth: 1, linestyle: 1, fontsize: 10, horzLabelsAlign: 'center', vertLabelsAlign: 'middle' });
  const scale = { low: Math.min(...bars.map(b => b.low)), high: Math.max(...bars.map(b => b.high)) };
  const fx = mode === 'FOREX_MAJORS';
  const onh = fx ? 'ASIA HIGH' : 'ONH', onl = fx ? 'ASIA LOW' : 'ONL';
  for (const day of session.days) {
    for (const w of day.windows) {
      add('rectangle', '', [p(w.from, scale.high), p(w.to, scale.low)],
        { color: '#26365e', backgroundColor: '#4977ba', transparency: 96, fillBackground: true, linewidth: 1 });
    }
    const window = day.windows[0];
    if (!window || day.high === undefined) continue;
    const latestLocked = day === session.current && session.rangeLocked;
    const to = latestLocked ? undefined : day.windows.at(-1).to;
    line(onh, window.from, to, '#67ccd6', day.high);
    line(onl, window.from, to, '#67ccd6', day.low);
    const event = day.events.findLast(e => e.state.startsWith('SWEEP') || e.state.startsWith('BREAKOUT'));
    if (!event) continue;
    const label = event.state.startsWith('BREAKOUT') ? '[BREAKOUT_CONTINUATION]' :
      event.state === 'SWEEP_HIGH_ACTIVE' ? '[SWEEP_HIGH]' : '[SWEEP_LOW]';
    const bar = bars.find(b => b.time <= event.time && event.time < b.end);
    if (bar) add('text', label, [p(bar.time, event.price)], { color: '#67ccd6', fontsize: 11, bold: true });
  }
  for (const spike of news.spikes) {
    const to = Math.min(cutoff, spike.bar + 90 * 60);
    line('NEWS_HIGH', spike.bar, to, '#e8b05a', spike.high);
    line('NEWS_LOW', spike.bar, to, '#e8b05a', spike.low);
  }
  return shapes;
}

function timeframeSummary(data, style) {
  const { state, bars, resolution } = data;
  const report = drawingPlan(bars, state, { history: false, active: true,
    confirmationFirst: style === 'CONFIRMATION_FIRST' }).summary;
  return {
    resolution, phase: phase(state.mode), lastCloseTime: bars.at(-1).end, range: state.range,
    strong: state.mode ? state.guard.v : null, weak: state.mode && state.frozen ? state.tip.v : null,
    zones: report.eligible, imbalances: report.openImbalances, opposingImbalances: report.targets,
    efficientRange: report.efficientRange, rangeFill: report.fill, fillZone: report.fillZone,
  };
}

async function run() {
  const args = process.argv.slice(2);
  const option = name => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    if (!args[i + 1] || args[i + 1].startsWith('--')) throw Error(`Missing value for ${name}.`);
    return args[i + 1];
  };
  if (args.includes('--help')) {
    console.log('Usage: node scripts/jeafx-v51.mjs [--preview] [--active-only] [--sessions 5|6]\n' +
      '  [--market futures|forex] [--htf 240|60] [--ltf 2|1] [--no-macro] [--extreme-limit]\n' +
      '  [--calendar FILE] [--event ISO_TIMESTAMP=NAME]\n' +
      'Calendar JSON accepts {events:[{time:ISO_TIMESTAMP,name}],coveredDates:[YYYY-MM-DD]}.');
    return;
  }
  const chart = await getState();
  const [replay, signature, originalView] = await Promise.all([replayStatus(), chartSignature(), getVisibleRange()]);
  const market = option('--market') ?? 'futures';
  const mode = market === 'futures' ? 'FUTURES_US_INDEX' : 'FOREX_MAJORS';
  const style = args.includes('--extreme-limit') ? 'EXTREME_LIMIT_ALLOWED' : 'CONFIRMATION_FIRST';
  const htfResolution = option('--htf') ?? '240';
  const ltfResolution = option('--ltf') ?? (market === 'forex' ? '1' : '2');
  const n = Number(option('--sessions') ?? 6);
  if (!['futures', 'forex'].includes(market) || !['240', '60'].includes(htfResolution) ||
      !['2', '1'].includes(ltfResolution) || ![5, 6].includes(n)) throw Error('Unsupported mode, stack, or session count.');
  if (chart.resolution !== '15' || replay.is_autoplay_started) throw Error('Open the 15-minute chart and pause replay.');
  if (market === 'futures' && !/^CME(?:_MINI)?:(?:MES|MNQ)(?:1!|[FGHJKMNQUVXZ]\d+)$/.test(chart.symbol)) {
    throw Error('Futures session mode is restricted to CME MES/MNQ.');
  }
  if (market === 'forex' && !/:(?:EURUSD|GBPUSD|USDCAD|USDCHF|AUDUSD|NZDUSD|USDJPY)$/.test(chart.symbol)) {
    throw Error('Forex session mode requires a supported major spot pair.');
  }
  const filename = option('--calendar');
  const calendar = filename ? JSON.parse(await readFile(filename, 'utf8')) : {};
  calendar.events ??= [];
  const single = option('--event');
  if (single) {
    const i = single.indexOf('=');
    if (i < 0) throw Error('Use --event ISO_TIMESTAMP=NAME.');
    calendar.events.push({ time: single.slice(0, i), name: single.slice(i + 1) });
  }
  calendar.events = calendar.events.map(e => ({ ...e, time: typeof e.time === 'string' ? Date.parse(e.time) / 1000 : e.time }))
    .sort((a, b) => a.time - b.time);
  if (calendar.events.some(e => !Number.isFinite(e.time) || !e.name)) throw Error('Invalid calendar event.');
  const cutoff = replay.is_replay_started ? replay.current_date + 1 : Math.floor(Date.now() / 1000);
  const data = {};
  const tierSpecs = [
    ['MTF', '15', 900, 2500], ['HTF', htfResolution, Number(htfResolution) * 60, 650],
    ['LTF', ltfResolution, Number(ltfResolution) * 60, 2500],
    ...(!args.includes('--no-macro') ? [['MACRO', 'D', 86400, 650]] : []),
  ];
  try {
    for (const [key, resolution, seconds, count] of tierSpecs) {
      if (key !== 'MTF' && !(await setTimeframe({ timeframe: resolution })).chart_ready) {
        throw Error(`TradingView did not load ${resolution}.`);
      }
      const [source, current] = await Promise.all([getOhlcv({ count, summary: false }), replayStatus()]);
      if (current.current_date !== replay.current_date || current.is_replay_started !== replay.is_replay_started) {
        throw Error('Replay moved during the timeframe scan.');
      }
      const bars = finalized(source.bars, seconds, cutoff, mode);
      const start = key === 'MTF' ? (market === 'futures' ? sessionStart(bars, n) : (() => {
        const keys = bars.map(b => londonDay.format(b.time * 1000));
        const first = [...new Set(keys)].at(-(n + 1));
        return keys.indexOf(first);
      })()) : Math.max(200, bars.length - (key === 'LTF' ? 1500 : 280));
      data[key] = { resolution, bars, state: analyze(bars, { start, tick: signature.tick, seconds, v51: true }) };
    }
  } finally {
    if ((await chartSignature()).interval !== '15') {
      await setTimeframe({ timeframe: '15' });
      await setVisibleRange(originalView.visible_range);
    }
  }
  const now = await chartSignature();
  if (now.symbol !== signature.symbol || now.last !== signature.last || now.interval !== '15') {
    throw Error('The 15-minute chart changed before drawing.');
  }
  const { MTF: mtf, HTF: htf, LTF: ltf, MACRO: macro } = data;
  const mtfBars = mtf.bars.slice(mtf.state.start);
  const observations = [mtf, ltf].flatMap(t => {
    const indexed = new Map();
    for (const event of t.state.bos) {
      const events = indexed.get(event.i) ?? [];
      events.push({ ...event, tier: t === ltf ? 'LTF' : 'MTF', close: t.bars[event.i].close,
        pivot: t.bars[event.target.i].time });
      indexed.set(event.i, events);
    }
    return t.bars.flatMap((b, i) => b.time >= mtfBars[0].time ? [{ ...b, events: indexed.get(i) }] : []);
  }).sort((a, b) => a.end - b.end);
  const session = sessionStates(mtfBars, observations, mode, cutoff);
  const news = calendarAt(calendar, cutoff, ltf, mtfBars, mode);
  const gate = { green: session.volumeOpen && news.covered && !news.blackout.length && news.postNewsConfirmed,
    reason: !session.volumeOpen ? 'OUTSIDE_HIGH_VOLUME_WINDOW' : news.blackout.length ? 'DATA_BLACKOUT' :
      !news.covered ? 'NEWS_CALENDAR_UNVERIFIED' : !news.postNewsConfirmed ? 'WAIT_POST_NEWS_STRUCTURE' : null };
  const plan = drawingPlan(mtf.bars, mtf.state, { tier: 'MTF', history: !args.includes('--active-only'),
    confirmationFirst: style === 'CONFIRMATION_FIRST' });
  const parent = drawingPlan(htf.bars, htf.state, { tier: 'HTF', active: true, history: false, confirmationFirst: true });
  // The chart stays on 15m. Plot HTF POIs and boundaries there, plus the full MTF layer.
  const overlays = parent.shapes.filter(shape => shape.shape === 'horizontal_ray' ||
    (shape.shape === 'rectangle' && /(DEMAND|SUPPLY|IMB|CONSOLIDATION|EFFICIENT RANGE)/.test(shape.label)));
  for (const shape of overlays) {
    shape.points[0].time = Math.max(shape.points[0].time, mtfBars[0].time);
    if (shape.points.length === 2) shape.points[1].time = mtfBars.at(-1).end;
  }
  const daily = session.current;
  const draw = [...sessionPlans(session, news, mtfBars, cutoff, mode), ...overlays, ...plan.shapes];
  const [lastLocked] = session.days.filter(day => day.windows.length && day.high !== undefined).slice(-1);
  const rangeReport = day => day?.high === undefined ? null : { day: day.key, low: day.low, high: day.high,
    state: day.state, sweepExtreme: day.sweep ?? null, events: day.events };
  const setup = alignment({ macro, htf, mtf, ltf, gate, style, session });
  const position = Math.sign(Number(replay.position) || 0);
  const minute = clock(cutoff, mode === 'FOREX_MAJORS' ? london : eastern);
  const flatlineCutoffs = mode === 'FOREX_MAJORS' ? [1020] : [720, 960];
  if (position && flatlineCutoffs.some(t => minute >= t - 5 && minute <= t)) {
    setup.flags.push('CONSIDER_FLATTEN_BEFORE_FLATLINE');
  }
  const lastLtf = ltf.bars.at(-1);
  const opposingPoi = [htf.state, mtf.state, macro?.state].filter(Boolean).some(state =>
    state.zones.some(z => z.d === -position && lastLtf.high >= z.zlo && lastLtf.low <= z.zhi) ||
    state.target.some(z => z.d === -position && lastLtf.high >= z.remLo && lastLtf.low <= z.remHi));
  if (position && opposingPoi && ltf.state.bos.some(e => e.closeTime === lastLtf.end && e.d === -position)) {
    setup.flags.push('MANAGE_RISK_EARLY');
  }
  const summary = {
    version: '5.1', marketMode: mode, executionStyle: style, cutoff,
    timeframes: Object.fromEntries(Object.entries(data).map(([tier, t]) => [tier, timeframeSummary(t, style)])),
    alignment: setup,
    timing: { window: session.window, color: gate.green ? 'GREEN' : 'RED', reason: gate.reason,
      currentRangeLocked: session.rangeLocked, currentRange: rangeReport(daily), lastLocked: rangeReport(lastLocked),
      newsCoverageVerified: news.covered, blackouts: news.blackout, newsSpikes: news.spikes },
    history: { zones: plan.summary.historicalZones, imbalances: plan.summary.historicalImbalances },
    drawingsPlanned: draw.length,
  };
  if (!args.includes('--preview')) {
    // Timeframe changes can evict earlier bars from the active pane even when
    // replay stays in place. Reload enough 15m bars for native point anchoring.
    await getOhlcv({ count: 1800, summary: false });
    await setVisibleRange({ from: mtfBars[0].time, to: mtfBars.at(-1).end });
    summary.drawings = await render(draw, signature,
      ['JEAFX v4.1', 'JEAFX v5.1 [MTF]', 'JEAFX v5.1 [HTF]', 'JEAFX v5.1 [SESSION]']);
  }
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await run(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
  finally { await disconnect(); }
}
