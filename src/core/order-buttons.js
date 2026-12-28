/* global window, performance */

export function validateOrderRequest(request) {
  if (request?.action === 'cancel-all') return request;
  if (!['buy', 'sell'].includes(request?.side) || !['limit', 'stop'].includes(request?.type)) throw new Error('Expected buy/sell and limit/stop');
  if (!Number.isSafeInteger(request.quantity) || request.quantity < 1) throw new Error('Quantity must be a positive whole number');
  if (!Number.isFinite(request.price)) throw new Error('No chart price captured');
  return request;
}

/** Evaluate only on the caller's pinned CDP client; never reconnect implicitly. */
export async function evaluateOrderPage(client, expression) {
  const response = await client.Runtime.evaluate({ expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) {
    const error = new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || 'Order page evaluation failed');
    error.pageException = true;
    throw error;
  }
  return response.result?.value;
}

export async function runOrder(request, policy, client) {
  validateOrderRequest(request);
  if (!client?.Runtime?.evaluate) throw new Error('A pinned chart client is required');
  try {
    return await evaluateOrderPage(client, `(${orderInPage.toString()})(${JSON.stringify(request)}, ${JSON.stringify(policy)})`);
  } catch (error) {
    if (error.pageException) throw error; // Page validation rejected before submission.
    // The page may already have sent the order when its transport disappeared.
    // Never retry or allow the queue to continue on an unknown outcome.
    return { action: request.action, mode: policy.mode, broker: policy.broker, symbol: policy.symbol,
      side: request.side, type: request.type, quantity: request.quantity, price: request.price,
      submitted: null, uncertain: true,
      error: 'Chart connection failed; inspect broker orders before retrying: ' + error.message };
  }
}

// Keep self-contained: this function is serialized into the connected chart.
export async function orderInPage(request, policy) {
  const started = performance.now();
  const isAuto = policy.mode === 'auto';
  const seriesSymbol = s => s?.proSymbol?.() || s?.symbolInfo?.()?.pro_name || s?.symbol?.();
  if (!['paper', 'replay', 'dry-run', 'live', 'broker-demo', 'connected', 'auto'].includes(policy.mode)) throw new Error('Unknown execution mode');
  if (request.action !== 'cancel-all' && (!Number.isSafeInteger(request.quantity) || request.quantity < 1 || !Number.isFinite(request.price))) throw new Error('Invalid quantity or price');
  if (request.action !== 'cancel-all' && (!['buy', 'sell'].includes(request.side) || !['limit', 'stop'].includes(request.type))) throw new Error('Unsupported order type');
  if (!Number.isFinite(request.capturedAt) || Date.now() - request.capturedAt > 5000 || request.capturedAt > Date.now() + 1000) throw new Error('Captured price expired; move the pointer and press again');
  const trading = window.TradingViewApi?._tradingService?.trading();
  const broker = trading?.activeBroker();
  if (!broker) throw new Error('No connected broker');
  const identity = () => ({ id: broker.metainfo().id, title: broker.metainfo().title, account: String(broker.currentAccount()), accountType: broker.currentAccountType() });
  const original = identity();
  const expectedBrokerId = isAuto ? request.brokerId : policy.brokerId;
  const expectedBroker = isAuto ? request.broker : policy.broker;
  const expectedAccount = isAuto ? request.account : policy.account;
  const expectedAccountType = isAuto ? request.accountType : policy.accountType;
  const expectedReplaySession = isAuto ? request.replaySession : policy.replaySession;
  const replayApi = window.TradingViewApi._replayApi || (original.id === 'REPLAYBROKER' ? (await window.TradingViewApi._loadReplayController?.())?.controller : null);
  const replayDestination = policy.mode === 'replay' || ((policy.mode === 'connected' || isAuto) && expectedBrokerId === 'REPLAYBROKER');
  const assertDestination = () => {
    const current = identity();
    if ((expectedBrokerId && current.id !== expectedBrokerId) || (expectedAccountType && current.accountType !== expectedAccountType)) throw new Error('Broker identity or account type changed');
    if (trading.activeBroker() !== broker || !broker.isConnected() || current.id !== original.id || current.account !== original.account) throw new Error('Broker or account changed');
    if (current.title !== expectedBroker || current.account !== expectedAccount) throw new Error('Connected broker/account does not match the configured destination');
    const replay = trading.isInReplay();
    const inReplay = typeof replay?.value === 'function' ? replay.value() : replay;
    if (policy.mode === 'connected' || isAuto) {
      const names = { Paper: ['Paper Trading'], REPLAYBROKER: ['Replay Broker', 'Replay Trading'], WEBULL: ['Webull'], TRADESTATION: ['TradeStation'] };
      if (!expectedBrokerId || !expectedAccountType || !names[current.id]?.includes(current.title) || !['demo', 'live'].includes(current.accountType)) throw new Error('Unsupported connected broker/account');
      if (current.accountType === 'live' && (request.liveLocked === true || (policy.allowLive !== true && request.liveArmed !== true))) throw new Error('Live submission has not been explicitly enabled');
      if (['Paper', 'REPLAYBROKER'].includes(current.id) && current.accountType !== 'demo') throw new Error('Simulator account required');
    }
    if (replayDestination) {
      if (!inReplay || current.id !== 'REPLAYBROKER' || current.accountType !== 'demo') throw new Error('Replay mode requires the active Replay Broker');
      const api = replayApi;
      const started = api?.isReplayStarted();
      const replayTime = api?.currentDate?.() ?? api?.replayCurrentDate?.();
      const date = typeof replayTime?.value === 'function' ? replayTime.value() : replayTime;
      if (!(typeof started?.value === 'function' ? started.value() : started) || !Number.isFinite(date)) throw new Error('Start Replay before placing replay orders');
      if (!expectedReplaySession || broker.sessionId() !== expectedReplaySession || request.replaySession !== expectedReplaySession) throw new Error('Replay session changed; restart the Replay order service');
      if (!Number.isFinite(request.replayTime) || date < request.replayTime) throw new Error('Replay was rewound after this press; nothing submitted');
    } else if (inReplay) throw new Error('Replay is active; start the service in Replay mode');
    if (policy.mode === 'paper' && (current.id !== 'Paper' || current.accountType !== 'demo')) throw new Error('Paper mode requires the Paper Trading simulator');
    if (policy.mode === 'broker-demo' && (current.id !== 'TRADESTATION' || current.title !== 'TradeStation' || current.accountType !== 'demo')) throw new Error('TradeStation demo mode requires a demo account');
    if (policy.mode === 'live' && (policy.allowLive !== true || current.accountType !== 'live' || !((current.title === 'Webull' && current.id === 'WEBULL') || (current.title === 'TradeStation' && current.id === 'TRADESTATION')))) throw new Error('Live submission has not been explicitly enabled for this broker and live account');
  };
  assertDestination();
  // Replay's facade can lag while paused. Read positions and orders from the
  // same native transport, including the same chart-host symbol repair.
  const readReplay = async capability => {
    const native = broker._brokerConnection._brokerConnection.currentAccountApi()[capability];
    if (!native?.get) throw new Error('Replay ' + capability + ' unavailable');
    const transport = native._transport;
    const reports = transport?.getAllChartsTradingData?.();
    if (!reports?.some(report => !report.symbol)) return native.get();
    // Some multi-pane Replay reports have an empty symbol. Resolve only from
    // their exact chart-model host and the startup-pinned contract. Keep the
    // broker's native order/bracket conversion and original report unchanged.
    const widgets = window.TradingViewApi._chartWidgetCollection?.getAll?.() || [];
    const corrected = await Promise.all(reports.map(async report => {
      if (report.symbol) return report;
      const chart = widgets.find(w => String(w.model().id()) === String(report.hostId));
      if (!chart) throw new Error('Replay order report has an unknown chart host; restart the order service');
      const chartSymbol = seriesSymbol(chart.model().mainSeries());
      if (isAuto) {
        const resolved = await trading.getActualSymbol(chartSymbol);
        if (!resolved?.symbol) throw new Error('Replay order report contract could not be resolved');
        return { ...report, symbol: resolved.symbol };
      }
      const pinned = policy.charts?.length
        ? policy.charts.find(item => item.id === String(chart.id()) && item.chartSymbol === chartSymbol)
        : chartSymbol === request.chartSymbol ? { symbol: policy.symbol } : null;
      if (!pinned) throw new Error('Replay order report chart was not registered at startup');
      const resolved = await trading.getActualSymbol(chartSymbol);
      if (resolved.symbol !== pinned.symbol) throw new Error('Replay order report contract changed; restart the order service');
      return { ...report, symbol: resolved.symbol };
    }));
    const readTransport = Object.create(transport);
    Object.defineProperty(readTransport, 'getAllChartsTradingData', { value: () => corrected });
    const reader = Object.create(native);
    Object.defineProperty(reader, '_transport', { value: readTransport });
    return reader.get();
  };
  const readOrders = replayDestination ? () => readReplay('ordersCapability') : () => broker.orders();
  if (request.action === 'cancel-all') {
    const common = { action: 'cancel-all', mode: policy.mode, broker: original.title };
    const pending = order => [3, 4, 6].includes(order.status);
    const targets = (await readOrders()).filter(pending);
    const ids = targets.map(order => String(order.id));
    if (ids.some(id => !id || id === 'undefined' || id === 'null')) throw new Error('Open order is missing an ID');
    assertDestination();
    if (policy.mode === 'dry-run') return { ...common, submitted: false, verified: true, wouldCancel: ids.length };
    let attempted = 0;
    const errors = [];
    try {
      for (const id of ids) {
        assertDestination();
        attempted++;
        try { await broker.cancelOrder(id); }
        catch (error) { errors.push({ id, error: error.message }); }
      }
      const deadline = performance.now() + 3000;
      let remaining;
      do {
        assertDestination();
        remaining = await readOrders();
        if (!remaining.some(pending)) break;
        await new Promise(resolve => setTimeout(resolve, 30));
      } while (performance.now() < deadline);
      const open = remaining.filter(pending).map(order => String(order.id));
      const cancelled = ids.filter(id => !remaining.some(order => String(order.id) === id) || remaining.some(order => String(order.id) === id && order.status === 1)).length;
      const filledDuringCancel = ids.filter(id => remaining.some(order => String(order.id) === id && order.status === 2)).length;
      return { ...common, submitted: attempted > 0, attempted, cancelled, filledDuringCancel, remaining: open.length, errors,
        verified: open.length === 0, uncertain: open.length > 0,
        ...(open.length ? { error: 'Some orders remain open; inspect broker orders before retrying' } : {}), totalMs: performance.now() - started };
    } catch (error) {
      if (!attempted) throw error;
      return { ...common, submitted: null, attempted, uncertain: true, error: 'Cancellation outcome unknown; inspect broker orders: ' + error.message };
    }
  }
  const readChartSymbol = () => {
    if (!request.chartId) return trading.linking().value().symbol;
    const chart = window.TradingViewApi._chartWidgetCollection?.getAll?.().find(chart => String(chart.id()) === request.chartId);
    if (!chart) throw new Error('Chart layout changed; restart the order service');
    return seriesSymbol(chart.model().mainSeries());
  };
  const chartSymbol = readChartSymbol();
  if (chartSymbol !== request.chartSymbol) throw new Error('Chart changed after the key press');
  const resolved = await trading.getActualSymbol(chartSymbol);
  const symbol = resolved.symbol;
  if (!isAuto) {
    const registered = policy.charts?.length
      ? policy.charts.find(chart => chart.chartSymbol === chartSymbol && (!request.chartId || chart.id === request.chartId))
      : { symbol: policy.symbol };
    if (!registered) throw new Error('Chart was not registered at startup; restart the order service');
    if (symbol !== registered.symbol) throw new Error('Tradable symbol changed: ' + symbol);
  } else if (!symbol) throw new Error('Tradable symbol unavailable for ' + chartSymbol);
  const [info, quotes] = await Promise.all([broker.symbolInfo(symbol), broker.quotesSnapshot(symbol)]);
  const tick = info.minTick;
  if (!Number.isFinite(tick) || tick <= 0 || info.variableMinTick) throw new Error('Unsupported or missing tick size');
  const price = Number((Math.round(request.price / tick) * tick).toFixed(10));
  const candleStop = request.priceSource === 'candle' && request.type === 'stop';
  let stopLoss;
  if (candleStop) {
    const candle = request.candle;
    if (!candle || ![candle.time, candle.high, candle.low, candle.tickSize, request.stopLoss].every(Number.isFinite) || candle.high < candle.low || Math.abs(candle.tickSize - tick) > tick * 1e-8) throw new Error('Valid candle and matching tick size required for the protective stop');
    const high = Number(((Math.ceil(candle.high / tick - 1e-8) + 2) * tick).toFixed(8));
    const low = Number(((Math.floor(candle.low / tick + 1e-8) - 2) * tick).toFixed(8));
    stopLoss = request.side === 'buy' ? low : high;
    const expectedEntry = request.side === 'buy' ? high : low;
    if (Math.abs(request.price - expectedEntry) > tick * 1e-6 || Math.abs(request.stopLoss - stopLoss) > tick * 1e-6 || (request.side === 'buy' ? stopLoss >= price : stopLoss <= price)) throw new Error('Candle entry or protective stop does not match the two-tick buffer');
  } else if (request.stopLoss !== undefined) throw new Error('Stop-loss brackets apply only to candle-based stop entries');
  const quantityInfo = info.qty;
  if (!quantityInfo || !Number.isFinite(quantityInfo.min) || !Number.isFinite(quantityInfo.max) || !Number.isFinite(quantityInfo.step) || quantityInfo.step <= 0 || request.quantity < quantityInfo.min || request.quantity > quantityInfo.max || Math.abs((request.quantity - quantityInfo.min) / quantityInfo.step - Math.round((request.quantity - quantityInfo.min) / quantityInfo.step)) > 1e-8) throw new Error('Quantity is outside broker instrument limits');
  const { bid, ask } = quotes;
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid > ask) throw new Error('Valid bid/ask quotes unavailable');
  const pending = request.type === 'limit' ? (request.side === 'buy' ? price < ask : price > bid) : (request.side === 'buy' ? price > ask : price < bid);
  if (!pending) throw new Error('Price would be marketable or already triggered; choose a pending price');
  const order = { symbol, side: request.side === 'buy' ? 1 : -1, type: request.type === 'limit' ? 1 : 3, qty: request.quantity, duration: { type: 'DAY' }, currentQuotes: { bid, ask }, [request.type === 'limit' ? 'limitPrice' : 'stopPrice']: price };
  // Decide from filled positions on this account and resolved contract, never
  // from pending orders, a previous key press or the cursor menu snapshot.
  const isAdding = async () => {
    const positions = replayDestination ? await readReplay('positionsCapability') : await broker.positions?.();
    if (!Array.isArray(positions)) throw new Error('Broker positions unavailable');
    let side = 0;
    for (const position of positions) {
      if (position?.qty === 0) continue;
      if (!position?.symbol) throw new Error('Broker position symbol unavailable');
      if (position.symbol !== symbol) continue;
      if (!Number.isFinite(position.qty) || position.qty < 0 || ![1, -1].includes(position.side) || (side && side !== position.side)) {
        throw new Error('Cannot determine position direction for ' + symbol);
      }
      side = position.side;
    }
    return side === order.side;
  };
  const scaleIn = candleStop && await isAdding();
  const candleBracket = candleStop && !scaleIn;
  // The broker owns the attached protection. Never submit a separate unlinked
  // stop or modify an earlier entry/position to implement this bracket.
  if (candleBracket) {
    const flags = broker.metainfo().configFlags;
    if (flags?.supportOrderBrackets !== true || flags?.supportStopLoss !== true) throw new Error('Connected broker does not support native stop-loss order brackets');
    order.stopLoss = stopLoss;
  }
  const prepared = await broker.createInitialPreOrder(order);
  if (prepared.symbol !== symbol || prepared.qty !== request.quantity || prepared.type !== (request.type === 'limit' ? 1 : 3) || prepared.side !== (request.side === 'buy' ? 1 : -1) || prepared[request.type === 'limit' ? 'limitPrice' : 'stopPrice'] !== price || prepared.parentId != null || prepared.id != null || prepared.isClose || (candleBracket ? prepared.stopLoss !== stopLoss : prepared.stopLoss != null) || prepared.takeProfit != null || prepared.exitLevels?.length) throw new Error('Broker defaults changed the requested order or protective stop');
  assertDestination();
  if (readChartSymbol() !== request.chartSymbol) throw new Error('Chart changed after the key press');
  if (Date.now() - request.capturedAt > 5000) throw new Error('Order preparation took too long; nothing submitted');
  const common = { mode: policy.mode, broker: original.title, symbol, side: request.side, type: request.type, quantity: request.quantity, price, ...(candleBracket ? { stopLoss } : {}), ...(scaleIn ? { scaleIn } : {}) };
  if (policy.mode === 'dry-run') return { ...common, submitted: false, verified: true, totalMs: performance.now() - started };
  const beforeOrders = await readOrders();
  const beforeIds = new Set(beforeOrders.map(item => String(item.id)));
  if (candleStop && (await isAdding()) !== scaleIn) throw new Error('Position changed during order preparation; nothing submitted');
  assertDestination();
  if (readChartSymbol() !== request.chartSymbol) throw new Error('Chart changed after the key press');
  if (Date.now() - request.capturedAt > 5000) throw new Error('Order preparation took too long; nothing submitted');
  let response, submissionFailure, thrown;
  let restore = () => {};
  // The facade swallows broker rejections and returns false. Observe only the
  // transport promise for this exact order object, preserving native notifications
  // and avoiding attribution of unrelated manual-order errors to this request.
  const connection = broker._brokerConnection;
  if (typeof connection?.placeOrder === 'function') {
    const originalPlace = connection.placeOrder;
    const descriptor = Object.getOwnPropertyDescriptor(connection, 'placeOrder');
    const observe = function (...args) {
      let result;
      try { result = originalPlace.apply(this, args); }
      catch (error) { if (args[0] === prepared) submissionFailure = error; throw error; }
      if (args[0] !== prepared) return result;
      return Promise.resolve(result).catch(error => { submissionFailure = error; throw error; });
    };
    try {
      Object.defineProperty(connection, 'placeOrder', { value: observe, writable: true, configurable: true });
      restore = () => {
        if (connection.placeOrder !== observe) return;
        if (descriptor) Object.defineProperty(connection, 'placeOrder', descriptor);
        else delete connection.placeOrder;
      };
    } catch { /* If observation is unavailable, retain conservative read-back. */ }
  }
  try { response = await broker.placeOrder(prepared); }
  catch (error) { submissionFailure ||= error; thrown = error; }
  finally { restore(); }
  const rejectionMessage = typeof submissionFailure === 'string' ? submissionFailure : submissionFailure?.message || '';
  const causes = [];
  for (let cause = submissionFailure, depth = 0; cause && depth < 5; cause = cause.cause, depth++) causes.push(cause);
  // Classify system/transport failures, rather than maintaining a whitelist of
  // business rejection messages. Errors come from this exact order's promise.
  const systemFailure = causes.some(error => {
    const status = Number(error?.statusCode ?? error?.status ?? error?.response?.status);
    const text = [typeof error === 'string' ? error : error?.message, error?.code, error?.name].filter(Boolean).join(' ');
    return status >= 500 || status === 408 || status === 429 ||
      /NetworkError|TypeError|AbortError|TimeoutError|network|socket|timed?\s*out|timeout|connection\s*(?:lost|closed|reset|refused|failed|error)|failed to fetch|fetch failed|disconnected|service unavailable|internal server error|bad gateway|aborted|ECONN|ENOTFOUND|ETIMEDOUT/i.test(text);
  });
  if ((response === false || thrown) && rejectionMessage && !systemFailure) {
    try {
      assertDestination();
      const currentOrders = await readOrders();
      // A contradictory accepted order overrides a rejection-looking error.
      const appeared = currentOrders.some(item => !beforeIds.has(String(item.id)) && item.symbol === symbol && item.qty === request.quantity && item.side === order.side && item.type === order.type && item[request.type === 'limit' ? 'limitPrice' : 'stopPrice'] === price);
      if (!appeared) return { ...common, submitted: false, rejected: true, verified: true, uncertain: false,
        error: rejectionMessage, totalMs: performance.now() - started };
    } catch (error) {
      return { ...common, submitted: null, uncertain: true, error: 'Cannot verify broker rejection; inspect orders before retrying: ' + error.message };
    }
  }
  if (thrown || systemFailure) return { ...common, submitted: null, uncertain: true, error: 'Submission outcome unknown; inspect broker orders before retrying: ' + (rejectionMessage || thrown?.message || 'Connection failed') };
  const id = response?.orderId ? String(response.orderId) : null;
  // Read-back never retries a submission. A missing acknowledgement stops the
  // caller instead of risking a duplicate order.
  const deadline = performance.now() + 3000;
  let entryWithoutProtection = null;
  try { do {
    assertDestination();
    const items = await readOrders();
    const matches = items.filter(item => id ? String(item.id) === id : !beforeIds.has(String(item.id)) && item.symbol === symbol && item.qty === request.quantity && item.side === order.side && item.type === order.type && item[request.type === 'limit' ? 'limitPrice' : 'stopPrice'] === price);
    if (matches.length > 1) return { ...common, submitted: null, uncertain: true, error: 'Multiple matching acknowledgements; inspect orders before retrying' };
    const actual = matches[0];
    if (actual && actual.status !== 4) {
      const verified = actual.symbol === symbol && actual.qty === request.quantity && actual.side === order.side && actual.type === order.type && actual[request.type === 'limit' ? 'limitPrice' : 'stopPrice'] === price;
      if (actual.status === 5) return { ...common, id: String(actual.id), submitted: false, rejected: true, verified: true, uncertain: false, status: actual.status,
        error: actual.message || actual.errorMessage || 'Broker rejected the order', totalMs: performance.now() - started };
      const accepted = actual.status === 6 || actual.status === 2;
      const isLinkedStop = child => String(child.parentId) === String(actual.id) && child.symbol === symbol &&
        child.side === -order.side && child.type === 3 && [3, 6, 2].includes(child.status);
      if (accepted && verified && scaleIn && (actual.stopLoss != null || items.some(child => isLinkedStop(child) && !beforeIds.has(String(child.id))))) {
        return { ...common, id: String(actual.id), submitted: true, verified: false, uncertain: true, error: 'Unexpected stop-loss on add; inspect broker orders before retrying' };
      }
      const protectionVerified = !candleBracket || actual.stopLoss === stopLoss ||
        items.some(child => isLinkedStop(child) && child.qty === request.quantity && child.stopPrice === stopLoss);
      if (accepted && verified && !protectionVerified) {
        entryWithoutProtection = String(actual.id);
        await new Promise(resolve => setTimeout(resolve, 30));
        continue;
      }
      return { ...common, id: String(actual.id), submitted: true, verified: verified && accepted, uncertain: !verified, status: actual.status, ...(accepted ? {} : { error: 'Broker returned order status ' + actual.status }), totalMs: performance.now() - started };
    }
    await new Promise(resolve => setTimeout(resolve, 30));
  } while (performance.now() < deadline); }
  catch (error) { return { ...common, id, submitted: null, uncertain: true, error: 'Submission read-back failed; inspect broker orders before retrying: ' + error.message }; }
  if (entryWithoutProtection) return { ...common, id: entryWithoutProtection, submitted: true, verified: false, uncertain: true, error: 'Entry acknowledged but its stop-loss protection could not be verified; inspect orders before retrying' };
  return { ...common, id, submitted: id ? true : null, uncertain: true, error: 'Order read-back is pending; inspect broker orders before retrying' };
}
