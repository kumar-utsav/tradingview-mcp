import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { validateMarkSnapshot } from './replay-markings.js';

export async function readReplayBridgeConfig() {
  const filename = process.env.REPLAY_BRIDGE_CONFIG ||
    `${homedir()}/.config/tradingview-mcp/replay-bridge.json`;
  const config = JSON.parse(await readFile(filename, 'utf8'));
  const base = new URL(config.backendUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
    throw Error('Invalid replay backend URL');
  }
  if (typeof config.token !== 'string' || config.token.length < 32) {
    throw Error('Replay bridge token is missing');
  }
  return { base, token: config.token };
}

export function createDayMarkingsClient({ base, token, request = fetch }) {
  async function query(date, symbol, capture) {
    const url = new URL(`/tradingview-markings/${encodeURIComponent(date)}/${encodeURIComponent(symbol)}`, base);
    const response = await request(url, {
      method: capture ? 'PUT' : 'GET',
      headers: { Authorization: `Bearer ${token}`, ...(capture && { 'Content-Type': 'application/json' }) },
      body: capture && JSON.stringify(capture),
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
    });
    if (!response.ok) {
      const detail = response.status === 409 ? ' (a newer or different snapshot already exists)' : '';
      throw Error(`Chart drawings for ${symbol} on ${date}: HTTP ${response.status}${detail}`);
    }
    const { snapshot } = await response.json();
    if (snapshot === null && !capture) return null;
    if (snapshot?.date !== date || snapshot.symbol !== symbol) throw Error('Chart drawing snapshot identity mismatch');
    validateMarkSnapshot(snapshot, symbol);
    return snapshot;
  }

  return {
    load: (date, symbol) => query(date, symbol),
    async save(source, date, snapshot, capturedAt) {
      const { symbol, marks } = snapshot;
      validateMarkSnapshot(snapshot, symbol);
      await query(date, symbol, { source, captured_at: capturedAt, marks });
      const saved = await query(date, symbol);
      if (saved?.source !== source || saved.captured_at !== capturedAt || !isDeepStrictEqual(saved.marks, marks)) {
        throw Error('Chart drawing snapshot did not match its PostgreSQL read-back');
      }
      return marks.length;
    },
  };
}

export async function loadDayMarkings(date, symbol) {
  return createDayMarkingsClient(await readReplayBridgeConfig()).load(date, symbol);
}

export async function saveDayMarkings(source, date, snapshot, capturedAt) {
  return createDayMarkingsClient(await readReplayBridgeConfig()).save(source, date, snapshot, capturedAt);
}
