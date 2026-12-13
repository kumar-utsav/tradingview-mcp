import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const archive = fileURLToPath(new URL('../../replay-markings/', import.meta.url));
const pointCounts = { horizontal_line: 1, horizontal_ray: 1, rectangle: 2, trend_line: 2, ray: 2 };
const styleKeys = [
  'linecolor', 'lineColor', 'color', 'linewidth', 'lineWidth', 'linestyle', 'lineStyle',
  'backgroundColor', 'fillBackground', 'transparency', 'extendLeft', 'extendRight',
  'showLabel', 'showPrice', 'text', 'textcolor', 'textColor', 'fontsize', 'fontSize',
  'bold', 'italic', 'horzLabelsAlign', 'vertLabelsAlign', 'borderColor', 'borderWidth',
];

// This selector also runs inside TradingView.
export function selectMarks(drawings, counts = pointCounts, keys = styleKeys) {
  const isScalar = value => typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
  const marks = [];
  for (const { name, points, properties = {}, replayOwned } of drawings) {
    if (replayOwned || properties.visible === false || !Object.hasOwn(counts, name)) continue;
    const anchors = points.map(({ time, price }) => ({ time, price }));
    if (anchors.length !== counts[name] || anchors.some(p => !Number.isFinite(p.price) || !Number.isSafeInteger(p.time))) {
      throw Error('Invalid chart anchors for ' + name);
    }
    const style = Object.fromEntries(Object.entries(properties).filter(([key, value]) => keys.includes(key) && isScalar(value)));
    if (properties.middleLine && typeof properties.middleLine === 'object') {
      style.middleLine = Object.fromEntries(Object.entries(properties.middleLine).filter(([key, value]) =>
        ['showLine', 'lineWidth', 'lineColor', 'lineStyle'].includes(key) && isScalar(value)));
    }
    marks.push({ name, points: anchors, properties: style });
  }
  return marks;
}

function chartMarks(chart, counts, registry) {
  const chartId = chart._chartWidget.id();
  const owned = new Set([...(registry?.[chartId + ':' + chart.symbol()]?.ids || []), ...(registry?.[chartId]?.ids || [])].map(String));
  return chart.getAllShapes().filter(s => !owned.has(String(s.id)) && Object.hasOwn(counts, s.name)).map(s => {
    const shape = chart.getShapeById(s.id);
    return { name: s.name, points: shape.getPoints(), properties: shape.getProperties() };
  });
}

export function snapshotExpression(chart) {
  return `(()=>{const c=${chart};const counts=${JSON.stringify(pointCounts)};return {symbol:c.symbol(),marks:(
    ${selectMarks})((${chartMarks})(c,counts,window.__tradeReplayAnnotationsV1),counts,${JSON.stringify(styleKeys)})};})()`;
}

export function validateMarkSnapshot(snapshot, symbol) {
  if (!/^[A-Z0-9_]+:[A-Z0-9_.!]+$/.test(snapshot?.symbol || '') || !Array.isArray(snapshot.marks)) {
    throw Error('Chart marking snapshot required');
  }
  if (snapshot.symbol !== symbol && (symbol.includes(':') || snapshot.symbol.split(':').pop() !== symbol)) {
    throw Error('Chart marking symbol does not match ' + symbol);
  }
  if (selectMarks(snapshot.marks).length !== snapshot.marks.length) throw Error('Invalid captured chart marking');
}

export function markingEntryDate(trade) {
  const first = Math.min(...trade.transactions.map(fill => Date.parse(fill.filledTime)));
  if (!Number.isFinite(first)) throw Error('Missing fill date for replay markings');
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Los_Angeles' }).format(first);
}

function filename(dir, source, id, date) {
  if (!['journal', 'backtest'].includes(source) || !Number.isSafeInteger(id) || id < 1 || !/^\d{4}-\d\d-\d\d$/.test(date)) {
    throw Error('Invalid replay marking identity');
  }
  return path.join(dir, `${date}-${source}-${id}.json`);
}

export async function saveMarks(source, id, date, snapshot, dir = archive) {
  const file = filename(dir, source, id, date);
  validateMarkSnapshot(snapshot, snapshot?.symbol);
  const marks = selectMarks(snapshot.marks);
  const bytes = JSON.stringify({ version: 1, source, id, date, symbol: snapshot.symbol, marks });
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  try {
    await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, file);
    if (await fs.readFile(file, 'utf8') !== bytes) throw Error('Replay marking verification failed');
  } finally {
    await fs.rm(temp, { force: true });
  }
  return marks.length;
}

export async function loadMarks(plan, dir = archive) {
  const { source, tradeId, trade } = plan.annotation;
  const date = markingEntryDate(trade);
  let data;
  try {
    data = JSON.parse(await fs.readFile(filename(dir, source, tradeId, date), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (data.version !== 1 || data.source !== source || data.id !== tradeId || data.date !== date || data.symbol !== plan.symbol) {
    throw Error('Replay marking identity mismatch');
  }
  validateMarkSnapshot(data, plan.symbol);
  return selectMarks(data.marks);
}

// Runs in the chart page. Only IDs returned by our own create calls are removable.
export async function restoreMarks(chart, marks, existing, replayTime) {
  const ids = [];
  const matchesPoints = (mark, points) => mark.points.length === points.length && mark.points.every((p, i) =>
    Math.abs(p.price - points[i].price) < 1e-7 && (mark.name === 'horizontal_line' || p.time === points[i].time));
  const matchesStyle = (expected, actual) => Object.entries(expected).every(([key, value]) =>
    key === 'middleLine'
      ? Object.entries(value).every(([prop, setting]) => actual?.[key]?.[prop] === setting)
      : actual?.[key] === value);
  try {
    for (const mark of marks) {
      if (existing.some(other => other.name === mark.name && matchesPoints(mark, other.points) &&
          matchesStyle(mark.properties, other.properties))) continue;
      const options = { shape: mark.name, disableSave: true, overrides: mark.properties, text: mark.properties.text || '' };
      const points = mark.name === 'horizontal_line' && replayTime ? [{ ...mark.points[0], time: replayTime }] : mark.points;
      const id = await (points.length === 1 ? chart.createShape(points[0], options) : chart.createMultipointShape(points, options));
      if (!id) throw Error('Missing replay drawing ID');
      ids.push(id);
      const shape = chart.getShapeById(id);
      if (!matchesPoints(mark, shape.getPoints())) shape.setPoints(points);
      if (!matchesPoints(mark, shape.getPoints())) throw Error('Replay marking anchors changed: ' + mark.name);
      if (!matchesStyle(mark.properties, shape.getProperties())) shape.setProperties(mark.properties, false);
      if (!matchesStyle(mark.properties, shape.getProperties())) throw Error('Replay marking style changed: ' + mark.name);
      existing.push(mark);
    }
    return ids;
  } catch (error) {
    const failures = [];
    for (const id of ids) {
      try { chart.removeEntity(id); }
      catch (failure) { failures.push(failure); }
    }
    if (failures.length) throw Error(error.message + '; replay marking cleanup failed');
    throw error;
  }
}
