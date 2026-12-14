#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { replayWithAnnotations } from '../src/core/replay-annotations.js';
import { createDayMarkingsClient, readReplayBridgeConfig } from '../src/core/day-markings.js';
import { CDP_HOST, CDP_PORT, disconnect } from '../src/connection.js';

const config = await readReplayBridgeConfig();
const { base } = config;
const { load } = createDayMarkingsClient(config);
const instance = randomUUID();
const name = process.env.REPLAY_BRIDGE_NAME || (typeof config.name === 'string' && config.name.trim()) || hostname();
const requireChart = process.env.REPLAY_BRIDGE_REQUIRE_CHART === '1';
let stopping = false;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function chartAvailable() {
  if (!requireChart) return true;
  try {
    const response = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/list`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return false;
    const targets = await response.json();
    return targets.some(target => target.type === 'page' && /tradingview\.com\/chart/i.test(target.url));
  } catch {
    return false;
  }
}

async function post(path, body = {}) {
  const response = await fetch(new URL(`/tradingview-replay/bridge/${path}`, base), {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
    body: JSON.stringify({ ...body, instance, name }), signal: AbortSignal.timeout(8000),
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || `Replay server returned ${response.status}`);
  return data;
}
// A heartbeat never claims a job. Execution stays strictly sequential.
const heartbeat = setInterval(async () => {
  if (await chartAvailable()) await post('heartbeat').catch(() => {});
}, 3000);
console.log('TradingView replay helper started');
let lastError = '';
try {
  while (!stopping) {
    try {
      if (!await chartAvailable()) { await sleep(1000); continue; }
      const { job } = await post('next');
      if (lastError) console.log('Replay server reconnected');
      lastError = '';
      if (!job) { await sleep(1000); continue; }
      let result, error;
      try {
        result = await replayWithAnnotations(job.plan, { loadDay: load });
        console.log(`Opened ${job.plan.symbol}: ${job.plan.targetLabel}`);
      } catch (failure) { error = failure.message; console.error(`Replay failed: ${error}`); }
      // Retry acknowledgment only: never repeat a chart mutation after a network failure.
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await post(`${job.id}/complete`, { result, error }); break; }
        catch (failure) { if (attempt === 2) throw failure; await sleep(1000); }
      }
    } catch (failure) {
      if (lastError !== failure.message) console.error(`Replay helper: ${failure.message}`);
      lastError = failure.message;
      await sleep(3000);
    }
  }
} finally { clearInterval(heartbeat); await disconnect(); }
