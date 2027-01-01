#!/usr/bin/env node
import net from 'node:net';
import { execFile } from 'node:child_process';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { ensureOrderConnection, startOrderServiceInBackground } from '../src/core/order-startup.js';
import { installReplayOrderSymbols } from '../src/core/replay-order-symbols.js';
import { installOrderHud } from '../src/core/order-hud.js';
import { installDaemon, uninstallDaemon } from '../src/core/order-daemon.js';
import { randomUUID } from 'node:crypto';
import CDP from 'chrome-remote-interface';
import { evaluate, evaluateAsync, disconnect, reconnectTo, CDP_HOST, CDP_PORT } from '../src/connection.js';
import { runOrder, validateOrderRequest, evaluateOrderPage } from '../src/core/order-buttons.js';
import { OrderButtonQueue } from '../src/core/order-button-queue.js';

export const socketPath = join(tmpdir(), `tv-order-buttons-${process.getuid()}.sock`);

function orderSummary(result) {
  const tpPart = result.takeProfit !== undefined
    ? ` · TP ${result.takeProfitQty ?? Math.ceil(result.quantity / 2)} @ ${result.takeProfit}`
    : '';
  const protection = result.scaleIn
    ? ' · add, no new SL/TP'
    : result.stopLoss !== undefined
      ? ` · SL ${result.stopLoss}${tpPart}`
      : '';
  return `${result.side} ${result.type} ${result.quantity} @ ${result.price}${protection} · ${result.symbol}`;
}

export function installKeys(mode, quantities, ownerId, brokerLabel) {
  const MIN_STOP_LOSS_DOLLARS = 200;
  const TAKE_PROFIT_RR = 2;
  if (!document.body) { document.addEventListener('DOMContentLoaded', () => installKeys(mode, quantities, ownerId, brokerLabel), { once: true }); return; }
  window.__tvOrderButtons?.dispose();
  document.getElementById('tv-order-buttons-status')?.remove();
  document.getElementById('tv-order-preview-status')?.remove();
  let pointer = null;
  let liveLocked = false;
  const onMove = event => { if (event.isTrusted) pointer = { x: event.clientX, y: event.clientY }; };
  const clearPointer = () => { pointer = null; };
  document.addEventListener('pointermove', onMove, true);
  document.addEventListener('pointerleave', clearPointer);
  window.addEventListener('blur', clearPointer);
  const outbox = [];
  const enqueue = message => {
    if (outbox.length >= 64) { console.warn('Order button link backlog; nothing added'); return; }
    outbox.push(message);
  };
  const feedback = text => enqueue({ feedback: text });
  feedback(mode === 'auto' ? 'AUTO ORDER SHORTCUTS · active on all charts' : mode === 'replay' ? 'REPLAY TRADING · historical simulated orders enabled' : mode === 'paper' ? 'PAPER TRADING · independent simulated orders enabled' : mode === 'connected' ? `${brokerLabel} · connected-account order shortcuts enabled` : mode === 'live' ? `LIVE ${brokerLabel} · real order submission enabled` : mode === 'broker-demo' ? `${brokerLabel} DEMO · simulated orders enabled` : `${brokerLabel} DRY RUN · nothing will be submitted`);
  const seriesSymbol = s => s?.proSymbol?.() || s?.symbolInfo?.()?.pro_name || s?.symbol?.();
  const capture = (requirePrice = true, side, type, quantity = quantities[0]) => {
    if (!document.hasFocus() || document.visibilityState !== 'visible') throw new Error('Focus the connected TradingView tab');
    const trading = window.TradingViewApi?._tradingService?.trading();
    let price, chartId, candle, stopLoss, takeProfit, takeProfitQty;
    let priceSource = 'crosshair';
    let chartSymbol = trading.linking().value().symbol;
    if (requirePrice) {
      const api = window.TradingViewApi;
      const charts = api._chartWidgetCollection?.getAll?.() || [api._activeChartWidgetWV.value()._chartWidget];
      const hits = [];
      for (const chart of charts) {
        const series = chart?.model().mainSeries();
        const pane = chart?.paneWidgets().find(p => p.state().dataSources().includes(series));
        const rect = pane?.canvasElement().getBoundingClientRect();
        if (pointer && rect && rect.right > rect.left && rect.bottom > rect.top && pointer.x >= rect.left && pointer.x < rect.right && pointer.y >= rect.top && pointer.y < rect.bottom) hits.push({ chart, series, pane, rect });
      }
      if (hits.length !== 1) throw new Error('Move the cursor over one price chart');
      const { chart, series, pane, rect } = hits[0];
      chartId = typeof chart.id === 'function' ? String(chart.id()) : null;
      chartSymbol = seriesSymbol(series);
      // Each chart has its own price scale, independent of the last clicked chart.
      price = series.priceScale().coordinateToPrice((pointer.y - rect.top) * pane.height() / rect.height, series.firstValue());
      if (!Number.isFinite(price)) throw new Error('Chart price scale is not ready');
      if (['buy', 'sell'].includes(side) && ['limit', 'stop'].includes(type)) {
        const scale = chart.model().timeScale();
        // The vertical crosshair selects a candle by X, independently of Y.
        // Resolve on the hovered pane, including its CSS/canvas scaling.
        const index = scale.coordinateToIndex((pointer.x - rect.left) * scale.width() / (rect.right - rect.left));
        const bar = Number.isFinite(index) ? series.bars().valueAt(index) : null;
        if (bar) {
          const info = series.symbolInfo();
          const tick = Number(info?.minmov) / Number(info?.pricescale);
          if (!Number.isFinite(tick) || tick <= 0) throw new Error('Chart tick size is not ready');
          if (![bar[0], bar[2], bar[3]].every(Number.isFinite) || bar[2] < bar[3]) throw new Error('Highlighted candle prices are not ready');
          const above = (side === 'buy') === (type === 'stop');
          // Align adjusted historical extremes outward before buffering so the
          // final valid order price stays at least two ticks beyond the candle.
          const high = Math.round(((Math.ceil(bar[2] / tick - 1e-8) + 2) * tick) * 1e8) / 1e8;
          const low = Math.round(((Math.floor(bar[3] / tick + 1e-8) - 2) * tick) * 1e8) / 1e8;
          price = above ? high : low;
          priceSource = 'candle';
          const rawPointValue = Number(info?.pointvalue);
          const pointValue = Number.isFinite(rawPointValue) && rawPointValue > 0
            ? rawPointValue
            : (['stock', 'dr', 'fund', 'etf', 'crypto', 'spot'].includes(info?.type) ? 1 : NaN);
          candle = { time: bar[0], high: bar[2], low: bar[3], tickSize: tick, ...(Number.isFinite(pointValue) ? { pointValue } : {}) };
          if (type === 'stop') {
            if (!Number.isFinite(pointValue) || pointValue <= 0) throw new Error('Chart point value is not ready');
            if (!Number.isSafeInteger(quantity) || quantity < 1) throw new Error('Quantity must be a positive whole number');
            const candleStopLoss = side === 'buy' ? low : high;
            const candleRiskTicks = Math.round(Math.abs(price - candleStopLoss) / tick);
            const dollarPerTick = pointValue * tick * quantity;
            const minRiskTicks = Math.ceil(MIN_STOP_LOSS_DOLLARS / dollarPerTick - 1e-9);
            const riskTicks = Math.max(candleRiskTicks, minRiskTicks);
            const riskDistance = riskTicks * tick;
            stopLoss = Math.round((side === 'buy' ? price - riskDistance : price + riskDistance) * 1e8) / 1e8;
            takeProfit = Math.round((side === 'buy' ? price + riskDistance * TAKE_PROFIT_RR : price - riskDistance * TAKE_PROFIT_RR) * 1e8) / 1e8;
            takeProfitQty = Math.ceil(quantity / 2);
          }
        }
      }
    }
    const broker = trading?.activeBroker?.();
    if (mode === 'auto' && !broker?.isConnected?.()) throw new Error('Connect a broker on this tab first');
    const meta = broker?.metainfo?.();
    const replayApi = window.TradingViewApi._replayApi || window.__tvOrderReplayController;
    const replayTime = replayApi?.currentDate?.() ?? replayApi?.replayCurrentDate?.();
    const autoMeta = mode === 'auto' ? {
      brokerId: meta?.id,
      broker: meta?.title,
      account: broker?.currentAccount ? String(broker.currentAccount()) : undefined,
      accountType: broker?.currentAccountType?.(),
      liveLocked,
    } : {};
    return { price, chartId, priceSource, ...(candle ? { candle } : {}), ...(stopLoss !== undefined ? { stopLoss } : {}), ...(takeProfit !== undefined ? { takeProfit } : {}), ...(takeProfitQty !== undefined ? { takeProfitQty } : {}), capturedAt: Date.now(), chartSymbol, ...autoMeta,
      ...(meta?.id === 'REPLAYBROKER' ? { replaySession: broker.sessionId(), replayTime: typeof replayTime?.value === 'function' ? replayTime.value() : replayTime } : {}) };
  };
  const onKey = e => {
    // F14/F15 can be intercepted before reaching Electron on macOS.
    const key = e.code || e.key;
    const index = key === 'F17' ? 1 : key === 'F18' ? 2 : ['F13', 'F14', 'F15', 'F16'].indexOf(key);
    const cancelling = key === 'F19' && !e.ctrlKey && !e.shiftKey;
    if ((index < 0 && !cancelling) || e.altKey || e.metaKey || !e.isTrusted) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.repeat) return;
    if (document.activeElement?.matches('input,textarea,[contenteditable="true"]')) { feedback('Finish editing the input before placing an order'); return; }
    try {
      if (cancelling) {
        enqueue({ request: { id: crypto.randomUUID(), action: 'cancel-all', ...capture(false) } });
        return;
      }
      const [side, type] = [['buy', 'limit'], ['buy', 'stop'], ['sell', 'limit'], ['sell', 'stop']][index];
      const quantity = quantities[e.ctrlKey ? (e.shiftKey ? 3 : 2) : (e.shiftKey ? 1 : 0)];
      enqueue({ request: { id: crypto.randomUUID(), side, type, quantity, ...capture(true, side, type, quantity) } });
    } catch (error) { feedback(error.message); }
  };
  document.addEventListener('keydown', onKey, true);
  window.__tvOrderButtons = {
    ownerId,
    drain: () => outbox.splice(0),
    feedback,
    capture,
    submit: request => enqueue({ request }),
    setPointer: (x, y) => { pointer = { x, y }; },
    getLiveLocked: () => liveLocked,
    setLiveLocked: locked => { liveLocked = !!locked; },
    dispose: () => { document.removeEventListener('keydown', onKey, true); document.removeEventListener('pointermove', onMove, true); document.removeEventListener('pointerleave', clearPointer); window.removeEventListener('blur', clearPointer); },
  };
}

export async function sessionSnapshot(client = null) {
  const read = client ? expression => evaluateOrderPage(client, expression) : evaluateAsync;
  return read(`(async () => {
    const trading = window.TradingViewApi?._tradingService?.trading();
    const broker = trading?.activeBroker();
    if (!broker?.isConnected()) throw new Error('Connect the intended broker first');
    const chartSymbol = trading.linking().value().symbol;
    const replay = trading.isInReplay();
    const inReplay = typeof replay?.value === 'function' ? replay.value() : replay;
    const api = window.TradingViewApi;
    const replayApi = api._replayApi || ((inReplay || broker.metainfo().id === 'REPLAYBROKER') ? (await api._loadReplayController?.())?.controller : null);
    window.__tvOrderReplayController = replayApi;
    const replayTime = replayApi?.currentDate?.() ?? replayApi?.replayCurrentDate?.();
    const widgets = window.TradingViewApi._chartWidgetCollection?.getAll?.() || [];
    const seriesSymbol = s => s?.proSymbol?.() || s?.symbolInfo?.()?.pro_name || s?.symbol?.();
    const charts = await Promise.all(widgets.map(async chart => {
      const chartSymbol = seriesSymbol(chart.model().mainSeries());
      return { id: String(chart.id()), chartSymbol, symbol: (await trading.getActualSymbol(chartSymbol)).symbol };
    }));
    return { charts, broker: broker.metainfo().title, brokerId: broker.metainfo().id,
      account: String(broker.currentAccount()), accountType: broker.currentAccountType(),
      symbol: (await trading.getActualSymbol(chartSymbol)).symbol, chartSymbol,
      inReplay,
      replaySession: broker.metainfo().id === 'REPLAYBROKER' ? broker.sessionId() : null,
      replayTime: typeof replayTime?.value === 'function' ? replayTime.value() : replayTime };
  })()`);
}

export async function selectOrderTarget(mode, targetId = null, executionBroker = 'Webull') {
  const targets = await CDP.List({ host: CDP_HOST, port: CDP_PORT });
  const eligible = [];
  for (const target of targets.filter(t => t.type === 'page' && /tradingview\.com\/chart/i.test(t.url) && (!targetId || t.id === targetId))) {
    let probe;
    try {
      probe = await CDP({ host: CDP_HOST, port: CDP_PORT, target: target.id });
      const { result } = await probe.Runtime.evaluate({ expression: `(()=>{const t=window.TradingViewApi?._tradingService?.trading(),b=t?.activeBroker(),r=t?.isInReplay();return {brokerId:b?.metainfo().id,title:b?.metainfo().title,visible:document.visibilityState==='visible',focused:document.hasFocus()&&document.visibilityState==='visible',replay:typeof r?.value==='function'?r.value():r}})()`, returnByValue: true });
      const state = result.value;
      if (state && (mode === 'connected' ? (state.visible || !!targetId) && ['Paper', 'REPLAYBROKER', 'WEBULL', 'TRADESTATION'].includes(state.brokerId) : mode === 'replay' ? state.brokerId === 'REPLAYBROKER' && state.replay : mode === 'paper' ? state.brokerId === 'Paper' && !state.replay : state.title === executionBroker && !state.replay)) eligible.push({ ...target, focused: state.focused });
    } catch {
      // Ignore tabs that closed or are not ready; they cannot be destinations.
    } finally { await probe?.close(); }
  }
  const selected = eligible.find(t => t.focused) || (eligible.length === 1 ? eligible[0] : null);
  if (!selected) throw new Error(eligible.length ? 'Multiple matching chart tabs; focus the intended tab or pass --target TARGET_ID' : 'No connected chart tab matches the requested execution mode');
  await reconnectTo(selected.id);
  return selected;
}

/** Terminal/Stage Manager can hide TradingView during launcher startup. */
export async function waitForOrderTarget(select, { timeoutMs = 30000, pause = () => new Promise(resolve => setTimeout(resolve, 500)), now = Date.now, onWait = () => {} } = {}) {
  const deadline = now() + timeoutMs;
  let announced = false;
  while (true) {
    try { return await select(); }
    catch (error) {
      if (!/No connected chart tab matches|Multiple matching chart tabs/.test(error.message)) throw error;
      if (!announced) { announced = true; onWait(); }
      if (now() >= deadline) throw new Error('Could not identify the intended TradingView tab. Bring TradingView and the desired connected chart to the front, then launch again. Existing service was left running.');
      await pause();
    }
  }
}

export async function serve({ mode, allowLive = false, quantities = [4, 3, 2, 1], targetId = null, executionBroker = 'Webull' }) {
  if (!['paper', 'replay', 'dry-run', 'live', 'broker-demo', 'connected'].includes(mode)) throw new Error('Choose a supported mode; the standard launcher uses --connected');
  if (!['Webull', 'TradeStation'].includes(executionBroker)) throw new Error('Unsupported broker');
  if (mode === 'connected') allowLive = true; // Explicit user-selected execution mode.
  if (mode === 'live' && !allowLive) throw new Error('Live activation requires --enable-live-orders');
  if (quantities.length !== 4 || quantities.some(qty => !Number.isSafeInteger(qty) || qty < 1)) throw new Error('--sizes requires four positive whole numbers');
  const choose = () => selectOrderTarget(mode, targetId, executionBroker);
  const target = mode === 'connected' && !targetId
    ? await waitForOrderTarget(choose, { onWait: () => console.log('Bring TradingView and the intended connected chart to the front. Waiting up to 30 seconds…') })
    : await choose();
  let c = await CDP({ host: CDP_HOST, port: CDP_PORT, target: target.id });
  const snapshot = await sessionSnapshot(c);
  if (mode === 'connected' ? !['Paper', 'REPLAYBROKER', 'WEBULL', 'TRADESTATION'].includes(snapshot.brokerId) || !['demo', 'live'].includes(snapshot.accountType) || !snapshot.account : mode === 'replay' ? snapshot.brokerId !== 'REPLAYBROKER' || snapshot.accountType !== 'demo' || !snapshot.inReplay || !Number.isFinite(snapshot.replayTime) : mode === 'paper' ? snapshot.brokerId !== 'Paper' || snapshot.accountType !== 'demo' || snapshot.inReplay : snapshot.broker !== executionBroker || snapshot.brokerId !== (executionBroker === 'TradeStation' ? 'TRADESTATION' : 'WEBULL') || snapshot.inReplay || (mode === 'broker-demo' && snapshot.accountType !== 'demo') || (mode === 'live' && snapshot.accountType !== 'live')) throw new Error('Active broker does not match the selected service mode');
  const policy = { mode, charts: snapshot.charts, brokerId: snapshot.brokerId, accountType: snapshot.accountType, broker: snapshot.broker, account: snapshot.account, symbol: snapshot.symbol, allowLive, replaySession: snapshot.replaySession };
  try {
    const entry = await lstat(socketPath);
    if (!entry.isSocket() || entry.uid !== process.getuid()) throw new Error('Refusing to replace unrelated socket-path contents');
    try {
      const reply = await send({ action: 'stop' });
      if (!reply.stopping) throw new Error('Existing service does not support automatic replacement; stop it once with Control+C');
      const deadline = Date.now() + 20000;
      while (true) {
        try { await lstat(socketPath); }
        catch (error) { if (error.code === 'ENOENT') break; throw error; }
        if (Date.now() >= deadline) throw new Error('Previous service is still shutting down; new service was not started');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    catch (error) { if (error.code !== 'ECONNREFUSED') throw error; await unlink(socketPath); }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const queue = new OrderButtonQueue();
  const history = [];
  let stopping = false;
  const link = { connected: true, lastPollAt: null, error: null };
  const display = text => console.log(JSON.stringify({ event: 'order-buttons', message: text }));
  const execute = async request => {
    if (stopping) throw new Error('Order button service is stopping');
    if (!link.connected || !link.lastPollAt || Date.now() - link.lastPollAt > 2000) throw new Error('Chart link is disconnected; wait for reconnection or restart the service');
    validateOrderRequest(request);
    if (typeof request.id !== 'string' || !request.id || request.id.length > 100) throw new Error('Missing request ID');
    const result = await queue.enqueue(request, async frozen => {
      if (stopping) throw new Error('Service replaced; queued order was not submitted');
      const result = await runOrder(frozen, policy, c);
      history.push(result);
      if (history.length > 32) history.shift();
      if (result.action === 'cancel-all') {
        display(result.uncertain ? 'CHECK ORDERS · ' + result.error : mode === 'dry-run' ? `DRY RUN · would cancel ${result.wouldCancel} pending orders` : `CANCEL ALL · ${result.cancelled} cancelled · ${result.remaining} remaining · ${result.filledDuringCancel} filled during cancellation`);
        return result;
      }
      const summary = orderSummary(result);
      await display(result.uncertain ? 'CHECK ORDERS · ' + result.error : result.error ? 'REJECTED · ' + result.error : mode === 'dry-run' ? `DRY RUN · ${summary} · nothing submitted` : `${mode.toUpperCase()} · ${summary} · ID ${result.id} · ${result.status === 2 ? 'FILLED' : 'working'} · ${Math.round(result.totalMs)} ms`);
      return result;
    });
    return result;
  };
  const handle = async message => {
    if (message.action === 'stop') {
      stopping = true;
      setTimeout(() => { void shutdown(); }, 25);
      return { stopping: true };
    }
    if (message.action === 'status') return { mode, broker: policy.broker, accountType: policy.accountType, symbol: policy.symbol, charts: policy.charts, target: target.id, quantities, pending: queue.pending, blocked: queue.blocked, link: { ...link, healthy: link.connected && !!link.lastPollAt && Date.now() - link.lastPollAt <= 2000 }, history };
    if (message.action !== 'order') throw new Error('Expected status or order');
    return execute(message.request);
  };
  const server = net.createServer(socket => {
    let input = '', handled = false;
    socket.setTimeout(15000, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', async chunk => {
      if (handled) return;
      input += chunk;
      if (input.length > 8192) { handled = true; socket.end(JSON.stringify({ error: 'Request too large' }) + '\n'); return; }
      if (!input.includes('\n')) return;
      handled = true;
      try { socket.end(JSON.stringify(await handle(JSON.parse(input.split('\n')[0]))) + '\n'); }
      catch (e) { socket.end(JSON.stringify({ error: e.message }) + '\n'); }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  await chmod(socketPath, 0o600);
  const ownerId = randomUUID();
  const source = `(${installKeys.toString()})(${JSON.stringify(mode)},${JSON.stringify(quantities)},${JSON.stringify(ownerId)},${JSON.stringify(policy.broker)});(${installReplayOrderSymbols.toString()})(${JSON.stringify(ownerId)},${JSON.stringify(policy)})`;
  const installed = await c.Page.addScriptToEvaluateOnNewDocument({ source });
  await evaluateOrderPage(c, source);
  // Pull the page outbox instead of relying on Runtime.bindingCalled events:
  // a binding function can remain in a reloaded page after its event link dies.
  let polling = false;
  let nextReconnectAt = 0;
  const poll = async () => {
    if (polling || stopping) return;
    polling = true;
    try {
      const response = await c.Runtime.evaluate({ expression: `(()=>{const keys=window.__tvOrderButtons,mapping=window.__tvOrderReplaySymbols;const mapped=${JSON.stringify(policy.brokerId)}!=='REPLAYBROKER'||(mapping?.ownerId===${JSON.stringify(ownerId)}&&mapping.isCurrent());return keys?.ownerId===${JSON.stringify(ownerId)}&&mapped?{installed:true,messages:keys.drain()}:{installed:false}})()`, returnByValue: true });
      if (response.exceptionDetails || !response.result?.value) throw new Error('Chart outbox unavailable');
      link.connected = true; link.lastPollAt = Date.now(); link.error = null;
      if (!response.result.value.installed) {
        await sessionSnapshot(c); // Restore the modern Replay controller after navigation.
        const installed = await c.Runtime.evaluate({ expression: source, returnByValue: true });
        if (installed.exceptionDetails) throw new Error('Could not restore the chart key handler');
      } else {
        for (const message of response.result.value.messages) {
          if (typeof message.feedback === 'string') display(message.feedback.slice(0, 1000));
          else if (message.request) void execute(message.request).catch(error => display('NOT SENT · ' + error.message.split('\n')[0].replace(/^JS evaluation error: Error: /, '')));
        }
      }
    } catch (error) {
      if (link.connected) display('Chart link lost; reconnecting to the same tab');
      link.connected = false; link.error = error.message;
      if (Date.now() >= nextReconnectAt) {
        nextReconnectAt = Date.now() + 2000;
        try { await c.close().catch(() => {}); c = await CDP({ host: CDP_HOST, port: CDP_PORT, target: target.id }); } catch { /* Never attach to another tab. */ }
      }
    } finally { polling = false; }
  };
  const pollTimer = setInterval(() => { void poll(); }, 25);
  await poll();
  console.log(JSON.stringify({ ready: true, mode, broker: policy.broker, accountType: policy.accountType, symbol: policy.symbol, socket: socketPath }));
  process.send?.({ type: 'order-buttons-ready', ready: true, pid: process.pid, broker: policy.broker, accountType: policy.accountType, symbol: policy.symbol });
  let shutdownStarted = false;
  const shutdown = async () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    stopping = true;
    clearInterval(pollTimer);
    await closeOrderService(server, async () => {
      while (polling) await new Promise(resolve => setTimeout(resolve, 25));
      await evaluateOrderPage(c, `if(window.__tvOrderButtons?.ownerId===${JSON.stringify(ownerId)}){window.__tvOrderButtons.dispose();delete window.__tvOrderButtons}`).catch(() => {});
      await evaluateOrderPage(c, `if(window.__tvOrderReplaySymbols?.ownerId===${JSON.stringify(ownerId)})window.__tvOrderReplaySymbols.dispose()`).catch(() => {});
      // Let accepted requests finish acknowledgement before disconnecting.
      while (queue.pending) await new Promise(resolve => setTimeout(resolve, 50));
      await c.Page.removeScriptToEvaluateOnNewDocument({ identifier: installed.identifier }).catch(() => {});
      await c.close().catch(() => {});
      await disconnect();
    });
    process.exit(0);
  };
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  return server;
}

async function claimOrderSocket() {
  try {
    const entry = await lstat(socketPath);
    if (!entry.isSocket() || entry.uid !== process.getuid()) throw new Error('Refusing to replace unrelated socket-path contents');
    try {
      const reply = await send({ action: 'stop' });
      if (!reply.stopping) throw new Error('Existing service does not support automatic replacement; stop it once with Control+C');
      const deadline = Date.now() + 20000;
      while (true) {
        try { await lstat(socketPath); }
        catch (error) { if (error.code === 'ENOENT') break; throw error; }
        if (Date.now() >= deadline) throw new Error('Previous service is still shutting down; new service was not started');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    } catch (error) {
      if (error.code !== 'ECONNREFUSED') throw error;
      await unlink(socketPath);
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

export function formatCaptureToast(result) {
  if (!result || typeof result !== 'object') return 'Capture saved';
  if (result.capture_kind === 'drawings_only') {
    return `Saved ${result.date} · drawings only (0 trades)`;
  }
  const count = Number.isFinite(result.trade_count) ? result.trade_count : (Array.isArray(result.trades) ? result.trades.length : 0);
  const tradesLabel = `${count} trade${count === 1 ? '' : 's'}`;
  const pnl = Number.isFinite(result.net_pnl)
    ? ` · ${result.net_pnl < 0 ? '-' : '+'}$${Math.abs(result.net_pnl).toFixed(2)} USD`
    : '';
  return `Saved ${tradesLabel} (${result.date})${pnl}`;
}

export function extractCaptureError(stderr, stdout, fallback = 'Capture failed') {
  const raw = String(stderr || stdout || fallback || 'Capture failed').trim();
  if (!raw) return 'Capture failed';
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const meaningful = lines.filter(line => (
    !/^at\s+/.test(line)
    && !/^\^+$/.test(line)
    && !/^Node\.js\s+v\d+/.test(line)
    && !/^\(node:\d+\)/.test(line)
    && !/^\(Use `node --trace-warnings/.test(line)
  ));
  return meaningful.pop() || lines[0] || String(fallback || 'Capture failed');
}

export function runCaptureBacktest({
  port = CDP_PORT,
  date = null,
  nodePath = process.execPath,
  timeoutMs = 180000,
  exec = execFile,
} = {}) {
  if (date != null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return Promise.reject(new Error('Capture date must be YYYY-MM-DD'));
  }
  if (!Number.isSafeInteger(port) || port <= 0) {
    return Promise.reject(new Error('Valid local CDP port required for capture'));
  }
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const scriptPath = join(repoRoot, 'workflows', 'backtest-capture-save.mjs');
  const envFile = join(repoRoot, '.env');
  const nodeArgs = ['--env-file-if-exists=' + envFile, scriptPath];
  if (date) nodeArgs.push(date);
  return new Promise((resolve, reject) => {
    exec(
      nodePath,
      nodeArgs,
      {
        cwd: repoRoot,
        env: { ...process.env, TV_CDP_PORT: String(port) },
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = extractCaptureError(stderr, stdout, err.message);
          reject(new Error(detail || err.message));
          return;
        }
        const raw = String(stdout || '').trim();
        const jsonStart = raw.indexOf('{');
        if (jsonStart < 0) {
          reject(new Error('Capture script returned no JSON result'));
          return;
        }
        try {
          resolve(JSON.parse(raw.slice(jsonStart)));
        } catch (parseErr) {
          reject(new Error(`Invalid capture output: ${parseErr.message}`));
        }
      },
    );
  });
}

/** Always-on multi-tab daemon: auto-attaches to all TradingView chart tabs and survives restarts. */
export async function serveAuto({ allowLive = true, lockLive = false, quantities = [4, 3, 2, 1], hud = true, ports = null } = {}) {
  const cdpPorts = (ports && ports.length ? ports : (process.env.TV_ORDER_CDP_PORTS ? process.env.TV_ORDER_CDP_PORTS.split(',').map(Number) : [CDP_PORT])).filter(p => Number.isSafeInteger(p) && p > 0);
  if (!cdpPorts.length) cdpPorts.push(CDP_PORT);
  if (quantities.length !== 4 || quantities.some(qty => !Number.isSafeInteger(qty) || qty < 1)) throw new Error('--sizes requires four positive whole numbers');
  await claimOrderSocket();
  const queue = new OrderButtonQueue();
  const history = [];
  const tabs = new Map();
  let stopping = false;
  let discovering = false;
  let capturing = false;
  const ownerId = randomUUID();
  const policy = { mode: 'auto', allowLive };
  const display = text => console.log(JSON.stringify({ event: 'order-buttons', mode: 'auto', message: text }));

  const source = [
    `(${installKeys.toString()})('auto',${JSON.stringify(quantities)},${JSON.stringify(ownerId)},'Auto')`,
    `(${installReplayOrderSymbols.toString()})(${JSON.stringify(ownerId)},{mode:'auto'})`,
    hud ? `(${installOrderHud.toString()})(${JSON.stringify(ownerId)},${JSON.stringify(quantities)},${JSON.stringify({ lockLive })})` : '',
  ].filter(Boolean).join(';');

  const notifyTab = (tab, text, kind = 'ok') => {
    display(text);
    if (hud && tab?.client) {
      tab.client.Runtime.evaluate({ expression: `window.__tvOrderHud?.toast(${JSON.stringify(text)},${JSON.stringify(kind)})`, returnByValue: true }).catch(() => {});
    }
  };

  const setHudCaptureBusy = (tab, busy) => {
    if (hud && tab?.client) {
      tab.client.Runtime.evaluate({ expression: `window.__tvOrderHud?.setCaptureBusy?.(${JSON.stringify(!!busy)})`, returnByValue: true }).catch(() => {});
    }
  };

  const handleCapture = async (request, tab) => {
    if (stopping) throw new Error('Order button service is stopping');
    if (capturing) {
      notifyTab(tab, 'Capture already in progress', 'err');
      return { skipped: true, reason: 'already_running' };
    }
    capturing = true;
    setHudCaptureBusy(tab, true);
    const date = typeof request?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(request.date) ? request.date : null;
    display(`CAPTURE BACKTEST · starting ${date || 'active replay date'} on port ${tab.port}`);
    try {
      const result = await runCaptureBacktest({ port: tab.port, date });
      notifyTab(tab, formatCaptureToast(result), 'ok');
      return result;
    } catch (error) {
      const clean = String(error.message || 'Capture failed').split('\n')[0].replace(/^Error:\s*/, '');
      notifyTab(tab, `Capture failed · ${clean}`, 'err');
      throw error;
    } finally {
      capturing = false;
      setHudCaptureBusy(tab, false);
    }
  };

  const execute = async (request, tab) => {
    if (stopping) throw new Error('Order button service is stopping');
    if (!tab?.connected || !tab.lastPollAt || Date.now() - tab.lastPollAt > 2000) throw new Error('Chart link is disconnected; wait for reconnection');
    validateOrderRequest(request);
    if (typeof request.id !== 'string' || !request.id || request.id.length > 100) throw new Error('Missing request ID');
    return queue.enqueue(request, async frozen => {
      if (stopping) throw new Error('Service replaced; queued order was not submitted');
      const result = await runOrder(frozen, policy, tab.client);
      history.push(result);
      if (history.length > 32) history.shift();
      if (result.action === 'cancel-all') {
        const msg = result.uncertain ? 'CHECK ORDERS · ' + result.error : `CANCEL ALL · ${result.cancelled} cancelled · ${result.remaining} remaining · ${result.filledDuringCancel} filled`;
        notifyTab(tab, msg, result.uncertain ? 'err' : 'ok');
        return result;
      }
      const summary = orderSummary(result);
      const isErr = !!(result.uncertain || result.error);
      const msg = result.uncertain ? 'CHECK ORDERS · ' + result.error : result.error ? 'REJECTED · ' + result.error : `${result.broker || 'ORDER'} · ${summary} · ${result.status === 2 ? 'FILLED' : 'working'} · ${Math.round(result.totalMs)} ms`;
      notifyTab(tab, msg, isErr ? 'err' : 'ok');
      return result;
    });
  };

  const detachTab = async (id, disposeInPage = false) => {
    const tab = tabs.get(id);
    if (!tab) return;
    tabs.delete(id);
    if (disposeInPage && tab.client) {
      await evaluateOrderPage(tab.client, `if(window.__tvOrderButtons?.ownerId===${JSON.stringify(ownerId)}){window.__tvOrderButtons.dispose();delete window.__tvOrderButtons}`).catch(() => {});
      await evaluateOrderPage(tab.client, `if(window.__tvOrderReplaySymbols?.ownerId===${JSON.stringify(ownerId)})window.__tvOrderReplaySymbols.dispose()`).catch(() => {});
      await evaluateOrderPage(tab.client, `if(window.__tvOrderHud?.ownerId===${JSON.stringify(ownerId)})window.__tvOrderHud.dispose()`).catch(() => {});
      if (tab.installedId) await tab.client.Page.removeScriptToEvaluateOnNewDocument({ identifier: tab.installedId }).catch(() => {});
    }
    await tab.client?.close().catch(() => {});
  };

  const attachTab = async (target, port) => {
    const key = `${port}:${target.id}`;
    if (tabs.has(key) || stopping) return;
    let client;
    try {
      client = await CDP({ host: CDP_HOST, port, target: target.id });
      const installed = await client.Page.addScriptToEvaluateOnNewDocument({ source });
      await evaluateOrderPage(client, source);
      await sessionSnapshot(client).catch(() => {});
      tabs.set(key, { key, id: target.id, port, title: target.title, url: target.url, client, installedId: installed.identifier, polling: false, connected: true, lastPollAt: Date.now(), error: null });
      display(`Attached to chart tab ${target.id} on port ${port} (${target.title || target.url})`);
    } catch {
      await client?.close().catch(() => {});
    }
  };

  const discover = async () => {
    if (discovering || stopping) return;
    discovering = true;
    try {
      for (const port of cdpPorts) {
        try {
          const targets = await CDP.List({ host: CDP_HOST, port });
          const chartTargets = targets.filter(t => t.type === 'page' && /tradingview\.com\/chart/i.test(t.url));
          const liveKeys = new Set(chartTargets.map(t => `${port}:${t.id}`));
          for (const [key, tab] of [...tabs.entries()]) {
            if (tab.port === port && !liveKeys.has(key)) await detachTab(key, false);
          }
          for (const target of chartTargets) {
            if (!tabs.has(`${port}:${target.id}`)) await attachTab(target, port);
          }
        } catch {
          for (const [key, tab] of [...tabs.entries()]) {
            if (tab.port === port) await detachTab(key, false);
          }
        }
      }
    } finally {
      discovering = false;
    }
  };

  const pollTab = async tab => {
    if (tab.polling || stopping) return;
    tab.polling = true;
    try {
      const checkExpr = `(()=>{const k=window.__tvOrderButtons;const h=${hud ? `window.__tvOrderHud?.ownerId===${JSON.stringify(ownerId)}` : 'true'};const b=window.TradingViewApi?._tradingService?.trading()?.activeBroker();const inReplay=b?.metainfo?.().id==='REPLAYBROKER';const r=!inReplay||(window.__tvOrderReplaySymbols?.ownerId===${JSON.stringify(ownerId)}&&window.__tvOrderReplaySymbols.isCurrent());return k?.ownerId===${JSON.stringify(ownerId)}&&h&&r?{installed:true,messages:k.drain()}:{installed:false}})()`;
      const response = await tab.client.Runtime.evaluate({ expression: checkExpr, returnByValue: true });
      if (response.exceptionDetails || !response.result?.value) throw new Error('Chart outbox unavailable');
      tab.connected = true; tab.lastPollAt = Date.now(); tab.error = null;
      if (!response.result.value.installed) {
        await sessionSnapshot(tab.client).catch(() => {});
        await tab.client.Runtime.evaluate({ expression: source, returnByValue: true });
      } else {
        for (const message of response.result.value.messages) {
          if (typeof message.feedback === 'string') display(message.feedback.slice(0, 1000));
          else if (message.request) {
            if (message.request.action === 'capture-backtest') {
              void handleCapture(message.request, tab).catch(() => {});
            } else {
              void execute(message.request, tab).catch(error => {
                const clean = error.message.split('\n')[0].replace(/^JS evaluation error: Error: /, '');
                notifyTab(tab, 'NOT SENT · ' + clean, 'err');
              });
            }
          }
        }
      }
    } catch {
      await detachTab(tab.key, false);
    } finally {
      tab.polling = false;
    }
  };

  const handle = async message => {
    if (message.action === 'stop') {
      stopping = true;
      setTimeout(() => { void shutdown(); }, 25);
      return { stopping: true };
    }
    if (message.action === 'status') {
      return {
        mode: 'auto',
        allowLive,
        lockLive,
        hud,
        quantities,
        ports: cdpPorts, tabs: [...tabs.values()].map(t => ({ id: t.id, port: t.port, title: t.title, connected: t.connected, healthy: t.connected && !!t.lastPollAt && Date.now() - t.lastPollAt <= 2000, lastPollAt: t.lastPollAt })),
        pending: queue.pending,
        blocked: queue.blocked,
        history,
      };
    }
    if (message.action === 'order') {
      const tab = (message.targetId && [...tabs.values()].find(t => t.id === message.targetId || t.key === message.targetId)) || [...tabs.values()][0];
      if (!tab) throw new Error('No TradingView chart tab is currently attached');
      return execute(message.request, tab);
    }
    if (message.action === 'capture-backtest') {
      const tab = (message.targetId && [...tabs.values()].find(t => t.id === message.targetId || t.key === message.targetId)) || [...tabs.values()][0];
      if (!tab) throw new Error('No TradingView chart tab is currently attached');
      return handleCapture({ date: message.date || null }, tab);
    }
    throw new Error('Expected status, stop, order, or capture-backtest');
  };

  const server = net.createServer(socket => {
    let input = '', handled = false;
    socket.setTimeout(15000, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', async chunk => {
      if (handled) return;
      input += chunk;
      if (input.length > 8192) { handled = true; socket.end(JSON.stringify({ error: 'Request too large' }) + '\n'); return; }
      if (!input.includes('\n')) return;
      handled = true;
      try { socket.end(JSON.stringify(await handle(JSON.parse(input.split('\n')[0]))) + '\n'); }
      catch (e) { socket.end(JSON.stringify({ error: e.message }) + '\n'); }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  await chmod(socketPath, 0o600);

  await discover();
  const discoverTimer = setInterval(() => { void discover(); }, 1500);
  const pollTimer = setInterval(() => {
    for (const tab of tabs.values()) void pollTab(tab);
  }, 25);

  console.log(JSON.stringify({ ready: true, mode: 'auto', allowLive, lockLive, hud, tabs: tabs.size, socket: socketPath }));
  process.send?.({ type: 'order-buttons-ready', ready: true, pid: process.pid, mode: 'auto', allowLive, lockLive, hud, tabs: tabs.size });

  let shutdownStarted = false;
  const shutdown = async () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    stopping = true;
    clearInterval(discoverTimer);
    clearInterval(pollTimer);
    await closeOrderService(server, async () => {
      while ([...tabs.values()].some(t => t.polling)) await new Promise(resolve => setTimeout(resolve, 25));
      while (queue.pending) await new Promise(resolve => setTimeout(resolve, 50));
      for (const id of [...tabs.keys()]) await detachTab(id, true);
      await disconnect();
    });
    process.exit(0);
  };
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  return server;
}

/** Keep the owned socket present until cleanup/acknowledgements are complete. */
export async function closeOrderService(server, cleanup) {
  await cleanup();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  // Node removes this server's Unix socket. Never unlink a replacement's path.
}

export async function send(message) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let text = '';
    socket.setTimeout(15000, () => socket.destroy(new Error('Response timed out; inspect orders before retrying')));
    socket.on('error', reject);
    socket.on('connect', () => socket.write(JSON.stringify(message) + '\n'));
    socket.on('data', chunk => { text += chunk; });
    socket.on('end', () => { try { resolve(JSON.parse(text)); } catch (e) { reject(e); } });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === 'status') console.log(JSON.stringify(await send({ action: 'status' }), null, 2));
    else if (args[0] === 'stop') console.log(JSON.stringify(await send({ action: 'stop' })));
    else if (args[0] === 'install-daemon') {
      const extraArgs = args.slice(1);
      const res = await installDaemon({ scriptPath: fileURLToPath(import.meta.url), extraArgs });
      console.log(JSON.stringify(res, null, 2));
    }
    else if (args[0] === 'uninstall-daemon') {
      try { await send({ action: 'stop' }); } catch { /* not running */ }
      const res = await uninstallDaemon();
      console.log(JSON.stringify(res, null, 2));
    }
    else if (args[0] === 'serve' || args[0] === 'start') {
      const modes = ['--auto', '--connected', '--paper', '--replay', '--live-webull', '--dry-run-webull', '--demo-tradestation', '--live-tradestation', '--dry-run-tradestation'].filter(flag => args.includes(flag));
      if (modes.length !== 1) throw new Error('Select exactly one execution mode');
      const sizeIndex = args.indexOf('--sizes');
      const quantities = sizeIndex < 0 ? [4, 3, 2, 1] : (args[sizeIndex + 1] || '').split(',').map(Number);
      if (modes[0] === '--auto') {
        if (args[0] === 'start') {
          await ensureOrderConnection().catch(err => console.log(err.message));
          console.log(JSON.stringify(await startOrderServiceInBackground(fileURLToPath(import.meta.url), args.slice(1))));
          console.log('Always-on shortcuts are ready. Closing this Terminal window will not stop them.');
          process.exit(0);
        }
        const portsIdx = args.indexOf('--ports'); await serveAuto({ allowLive: !args.includes('--no-live'), lockLive: args.includes('--lock-live'), hud: !args.includes('--no-hud'), quantities, ports: portsIdx < 0 ? null : (args[portsIdx + 1] || '').split(',').map(Number) });
      } else {
        if (args.includes('--target') && (!args[args.indexOf('--target') + 1] || args[args.indexOf('--target') + 1].startsWith('--'))) throw new Error('--target requires a chart target ID');
        const connection = await ensureOrderConnection();
        if (connection.launched) console.log('Opened TradingView with the local shortcut connection. Connect the intended account and bring its chart to the front.');
        if (args[0] === 'start') {
          console.log('Starting shortcuts in the background. Bring the intended connected TradingView chart to the front.');
          console.log(JSON.stringify(await startOrderServiceInBackground(fileURLToPath(import.meta.url), args.slice(1))));
          console.log('Shortcuts are ready. Closing this Terminal window will not stop them.');
          process.exit(0);
        }
        await serve({ executionBroker: modes[0].endsWith('-tradestation') ? 'TradeStation' : 'Webull', mode: modes[0] === '--connected' ? 'connected' : modes[0] === '--replay' ? 'replay' : modes[0] === '--paper' ? 'paper' : modes[0] === '--demo-tradestation' ? 'broker-demo' : modes[0].startsWith('--live-') ? 'live' : 'dry-run', allowLive: args.includes('--enable-live-orders'), quantities, targetId: args.includes('--target') ? args[args.indexOf('--target') + 1] : null });
      }
    }
    else if (args[0] === 'capture') {
      const date = args[1] && !args[1].startsWith('--') ? args[1] : null;
      const result = await runCaptureBacktest({ port: CDP_PORT, date });
      console.log(JSON.stringify(result, null, 2));
    }
    else if (args[0] === 'order') {
      const [, side, type, qty = '4'] = args;
      const status = await send({ action: 'status' });
      const targetId = status.mode === 'auto' ? status.tabs?.[0]?.id : status.target;
      if (!targetId) throw new Error('No TradingView chart tab is currently attached');
      await reconnectTo(targetId);
      const priceIndex = args.indexOf('--price');
      const snap = await sessionSnapshot();
      const capture = priceIndex < 0 ? await evaluate(`window.__tvOrderButtons.capture(true,${JSON.stringify(side)},${JSON.stringify(type)},${JSON.stringify(Number(qty))})`) : { price: Number(args[priceIndex + 1]), capturedAt: Date.now(), chartSymbol: snap.chartSymbol, brokerId: snap.brokerId, broker: snap.broker, account: snap.account, accountType: snap.accountType, replaySession: snap.replaySession, replayTime: snap.replayTime };
      const result = await send({ action: 'order', targetId, request: { id: randomUUID(), side, type, quantity: Number(qty), ...capture } });
      console.log(JSON.stringify(result, null, 2));
      if (result.error) process.exitCode = 1;
      await disconnect();
    } else throw new Error('Use start --auto | serve --auto | install-daemon | uninstall-daemon | start --connected | status | stop | capture [YYYY-MM-DD] | order buy|sell limit|stop quantity [--price PRICE]');
  } catch (error) { process.send?.({ type: 'order-buttons-error', error: error.message }); console.error(error.message); await disconnect(); process.exitCode = 1; }
}
