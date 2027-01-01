import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import { mkdtemp, lstat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, closeOrderService, installKeys, waitForOrderTarget } from '../scripts/order-buttons.mjs';
import { orderInPage, validateOrderRequest, runOrder } from '../src/core/order-buttons.js';
import { OrderButtonQueue } from '../src/core/order-button-queue.js';
import { buildLaunchAgentPlist, buildSystemdUnit, DAEMON_LABEL } from '../src/core/order-daemon.js';

const policy = { mode: 'paper', broker: 'Paper Trading', account: 'demo-account', symbol: 'CME_MINI:MES1!' };
const request = overrides => ({ side: 'buy', type: 'limit', quantity: 4, price: 7500.12, chartSymbol: policy.symbol, capturedAt: Date.now(), ...overrides });
function fixture(options = {}) {
  const orders = [];
  const calls = [];
  const cancellations = [];
  const replayTransport = { getAllChartsTradingData: () => options.emptyReportSymbol ? [{ hostId: options.replayHostId || 'right-model', symbol: '', data: { orders } }] : [] };
  const replayOrders = { _transport: replayTransport, async get() {
    if (options.emptyReportSymbol) return this._transport.getAllChartsTradingData().filter(r => r.symbol).flatMap(r => r.data.orders.map(o => ({ ...o, symbol: r.symbol })));
    return orders;
  } };
  const replayPositions = { _transport: replayTransport, async get() {
    const positions = options.positions || [];
    if (!options.emptyReportSymbol) return positions;
    return this._transport.getAllChartsTradingData().filter(r => r.symbol).flatMap(r => positions.map(p => ({ ...p, symbol: r.symbol })));
  } };
  const broker = {
    metainfo: () => ({ id: options.brokerId || 'Paper', title: options.title || 'Paper Trading', configFlags: { supportOrderBrackets: options.supportBrackets !== false, supportStopLoss: options.supportBrackets !== false } }),
    currentAccount: () => options.account || 'demo-account', currentAccountType: () => options.accountType || 'demo', isConnected: () => true,
    sessionId: () => options.session || 'replay-session',
    symbolInfo: async () => ({
      minTick: .25,
      pipSize: options.pipSize ?? .25,
      pipValue: options.pipValue ?? 1.25,
      ...(options.symbolType ? { type: options.symbolType } : {}),
      qty: { min: 1, max: 100, step: 1 },
    }),
    quotesSnapshot: async () => options.quotes || ({ bid: 7614, ask: 7614.5 }),
    createInitialPreOrder: async order => options.addBrackets ? { ...order, stopLoss: 7400 } : options.addTakeProfit ? { ...order, takeProfit: 8500 } : options.mutateTpLimit && order.type === 1 ? { ...order, qty: order.qty + 1 } : options.dropPreparedStop ? { ...order, stopLoss: undefined } : order,
    orders: async () => options.staleReplayCache ? [] : orders,
    positions: async () => options.staleReplayCache ? [] : options.positions || [],
    _brokerConnection: { _brokerConnection: { currentAccountApi: () => ({ ordersCapability: replayOrders, positionsCapability: replayPositions }) } },
    cancelOrder: async id => {
      cancellations.push(String(id));
      if (options.cancelFails) throw new Error('Cancel connection lost');
      const order = orders.find(o => String(o.id) === String(id));
      if (order) order.status = options.fillOnCancel ? 2 : 1;
      if (options.changeAccountOnCancel) options.account = 'changed-account';
    },
    placeOrder: async order => {
      if (options.facadeRejects && order.qty === 4) return broker._brokerConnection.placeOrder(order).catch(() => false);
      if (options.rejectTpLimit && order.type === 1) return broker._brokerConnection.placeOrder(order).catch(() => false);
      calls.push({ ...order });
      if (options.throws || (options.throwsOnTpLimit && order.type === 1)) throw new Error('network lost');
      if (options.omitReadbackTpLimit && order.type === 1) return undefined;
      orders.push({ ...order, id: String(orders.length + 1), status: (options.tpOrderStatus && order.type === 1) ? options.tpOrderStatus : (options.orderStatus || 6), message: options.orderMessage });
      if (options.omitReadbackStop || (options.childStop && order.stopLoss != null)) delete orders.at(-1).stopLoss;
      if (options.childStop && (order.stopLoss != null || options.unexpectedChildStop)) {
        const parentId = orders.at(-1).id;
        orders.push({ id: 'protective-stop-' + parentId, parentId, symbol: order.symbol, qty: order.qty, side: -order.side, type: 3, stopPrice: order.stopLoss, status: 6 });
      }
      return undefined; // Desktop adapter can return no ID; read-back must work.
    },
  };
  if (options.facadeRejects || options.rejectTpLimit) broker._brokerConnection.placeOrder = async order => { if (options.acceptBeforeError) orders.push({ ...order, id: 'accepted-despite-error', status: 6 }); throw Object.assign(new Error(options.facadeFailureMessage || 'Not enough buying power'), options.facadeErrorDetails); };
  const trading = { activeBroker: () => broker, isInReplay: () => ({ value: () => !!options.inReplay }), linking: () => ({ value: () => ({ symbol: policy.symbol }) }), getActualSymbol: async symbol => ({ symbol: options.symbolMap?.[symbol] || symbol }) };
  const replay = { isReplayStarted: () => ({ value: () => options.replayStarted !== false }), currentDate: () => ({ value: () => options.replayTime ?? 1700000000 }) };
  const fn = vm.runInNewContext(`(${orderInPage.toString()})`, { window: { TradingViewApi: { _chartWidgetCollection: { getAll: () => options.chartWidgets || [] }, _tradingService: { trading: () => trading }, _replayApi: options.modernReplay ? null : replay, _loadReplayController: async () => ({ controller: { isReplayStarted: replay.isReplayStarted, replayCurrentDate: replay.currentDate } }) } }, performance, Date, setTimeout });
  return { run: (r, p = policy) => fn(r, p), calls, orders, cancellations, broker, replayTransport };
}

test('opposite-side and repeated orders retain each prior order with unique IDs', async () => {
  const f = fixture();
  for (const r of [request({ quantity: 1 }), request({ side: 'sell', price: 8000, quantity: 2 }), request({ type: 'stop', price: 8000, quantity: 3 }), request({ side: 'sell', type: 'stop', price: 7500, quantity: 4 }), request({ quantity: 7 })]) {
    const result = await f.run(r);
    assert.equal(result.verified, true);
  }
  assert.equal(f.orders.length, 5);
  assert.equal(new Set(f.orders.map(o => o.id)).size, 5);
  assert.deepEqual(f.orders.map(o => o.qty), [1, 2, 3, 4, 7]);
  assert.equal(f.orders[0].limitPrice, 7500);
  assert.ok(f.calls.every(o => !o.id && !o.parentId && !o.stopLoss && !o.takeProfit));
});

const candleStop = (side = 'buy', overrides = {}) => {
  const high = overrides.candle?.high ?? 8000;
  const low = overrides.candle?.low ?? 7500;
  const tick = overrides.candle?.tickSize ?? 0.25;
  const pointValue = overrides.candle?.pointValue ?? 5;
  const quantity = overrides.quantity ?? 4;
  const entry = side === 'buy'
    ? Number(((Math.ceil(high / tick - 1e-8) + 2) * tick).toFixed(8))
    : Number(((Math.floor(low / tick + 1e-8) - 2) * tick).toFixed(8));
  const candleSl = side === 'buy'
    ? Number(((Math.floor(low / tick + 1e-8) - 2) * tick).toFixed(8))
    : Number(((Math.ceil(high / tick - 1e-8) + 2) * tick).toFixed(8));
  const riskTicks = Math.max(Math.round(Math.abs(entry - candleSl) / tick), Math.ceil(200 / (pointValue * tick * quantity) - 1e-9));
  const riskDist = riskTicks * tick;
  const stopLoss = Number((side === 'buy' ? entry - riskDist : entry + riskDist).toFixed(8));
  const takeProfit = Number((side === 'buy' ? entry + riskDist * 2 : entry - riskDist * 2).toFixed(8));
  const takeProfitQty = Math.ceil(quantity / 2);
  return request({
    side, type: 'stop', priceSource: 'candle', quantity,
    candle: { time: 1700000000, high, low, tickSize: tick, pointValue },
    price: entry, stopLoss, takeProfit, takeProfitQty, ...overrides,
  });
};
test('candle stop entries place entry+SL (no native TP) plus a separate opposite-side 50%-rounded-up limit at 2R', async () => {
  const f = fixture();
  const expectedPartial = { 4: 2, 3: 2, 2: 1, 1: 1, 7: 4 };
  for (const side of ['buy', 'sell']) for (const quantity of [4, 3, 2, 1, 7]) {
    const r = candleStop(side, { quantity }), result = await f.run(r);
    assert.equal(result.verified, true);
    assert.equal(result.stopLoss, r.stopLoss);
    assert.equal(result.takeProfit, r.takeProfit);
    assert.equal(result.takeProfitQty, expectedPartial[quantity]);
    assert.ok(result.id && result.takeProfitId && result.id !== result.takeProfitId);
    const entryCall = f.calls.at(-2);
    const tpCall = f.calls.at(-1);
    assert.equal(entryCall.type, 3);
    assert.equal(entryCall.side, side === 'buy' ? 1 : -1);
    assert.equal(entryCall.qty, quantity);
    assert.equal(entryCall.stopLoss, r.stopLoss);
    assert.equal(entryCall.takeProfit, undefined);
    assert.equal(tpCall.type, 1);
    assert.equal(tpCall.side, side === 'buy' ? -1 : 1);
    assert.equal(tpCall.qty, expectedPartial[quantity]);
    assert.equal(tpCall.limitPrice, r.takeProfit);
    assert.equal(tpCall.stopLoss, undefined);
    assert.equal(tpCall.takeProfit, undefined);
  }
  assert.equal(f.calls.length, 20); assert.equal(f.cancellations.length, 0);
});
test('candle stop widens SL to exact $200 risk floor when 2-tick loss < $200 and places partial 2R limit', async () => {
  // MES (tick 0.25, pointValue 5): 4-point candle -> 2-tick span is 5 pts = $100 for 4 contracts (< $200).
  // Floor widens risk to 10 pts ($200 exact) and places opposite 2-contract limit at 20 pts (2R).
  const f = fixture({ quotes: { bid: 7500, ask: 7500.25 } });
  const buySmall = candleStop('buy', { quantity: 4, candle: { time: 1700000000, high: 7502, low: 7498, tickSize: 0.25, pointValue: 5 } });
  assert.equal(buySmall.price, 7502.5);
  assert.equal(buySmall.stopLoss, 7492.5); // 10 pts * $5 * 4 = $200
  assert.equal(buySmall.takeProfit, 7522.5); // 20 pts = 2R
  assert.equal(buySmall.takeProfitQty, 2);
  const rBuy = await f.run(buySmall);
  assert.equal(rBuy.verified, true);
  assert.equal(rBuy.stopLoss, 7492.5);
  assert.equal(rBuy.takeProfit, 7522.5);
  assert.equal(rBuy.takeProfitQty, 2);
  assert.equal(f.calls.at(-1).side, -1);
  assert.equal(f.calls.at(-1).type, 1);
  assert.equal(f.calls.at(-1).qty, 2);
  assert.equal(f.calls.at(-1).limitPrice, 7522.5);

  const sellSmall = candleStop('sell', { quantity: 4, candle: { time: 1700000000, high: 7502, low: 7498, tickSize: 0.25, pointValue: 5 } });
  assert.equal(sellSmall.price, 7497.5);
  assert.equal(sellSmall.stopLoss, 7507.5); // $200 risk
  assert.equal(sellSmall.takeProfit, 7477.5); // 2R
  const rSell = await f.run(sellSmall);
  assert.equal(rSell.verified, true);
  assert.equal(rSell.stopLoss, 7507.5);
  assert.equal(rSell.takeProfit, 7477.5);
  assert.equal(f.calls.at(-1).side, 1);
  assert.equal(f.calls.at(-1).type, 1);
  assert.equal(f.calls.at(-1).qty, 2);
  assert.equal(f.calls.at(-1).limitPrice, 7477.5);

  // Large candle: 15-point candle -> 2-tick span is 16 pts = $320 for 4 contracts (>= $200), keep 2-tick SL and 2R partial limit.
  const buyLarge = candleStop('buy', { quantity: 4, candle: { time: 1700000000, high: 7515, low: 7500, tickSize: 0.25, pointValue: 5 } });
  assert.equal(buyLarge.price, 7515.5);
  assert.equal(buyLarge.stopLoss, 7499.5); // 16 pts = $320
  assert.equal(buyLarge.takeProfit, 7547.5); // 32 pts = 2R
  const rLarge = await f.run(buyLarge);
  assert.equal(rLarge.verified, true);
  assert.equal(rLarge.stopLoss, 7499.5);
  assert.equal(rLarge.takeProfit, 7547.5);
  assert.equal(rLarge.takeProfitQty, 2);

  // Same 15-point candle with 2 contracts: 16 pts * $5 * 2 = $160 (< $200) -> widens to 20 pts ($200) and 40 pts TP (qty 1).
  const buyTwo = candleStop('buy', { quantity: 2, candle: { time: 1700000000, high: 7515, low: 7500, tickSize: 0.25, pointValue: 5 } });
  assert.equal(buyTwo.stopLoss, 7495.5);
  assert.equal(buyTwo.takeProfit, 7555.5);
  assert.equal(buyTwo.takeProfitQty, 1);
  assert.equal((await f.run(buyTwo)).verified, true);

  // Exact $200 boundary: 9-point candle -> 2-tick span is 10 pts = $200 for 4 contracts -> keeps exact candle SL.
  const exactBoundary = candleStop('buy', { quantity: 4, candle: { time: 1700000000, high: 7509, low: 7500, tickSize: 0.25, pointValue: 5 } });
  assert.equal(exactBoundary.price, 7509.5);
  assert.equal(exactBoundary.stopLoss, 7499.5);
  assert.equal(exactBoundary.takeProfit, 7529.5);
  assert.equal((await f.run(exactBoundary)).verified, true);

  // Non-divisible quantity: 3 MES contracts ($3.75/tick) -> ceil(200 / 3.75) = 54 ticks (13.5 pts = $202.50 risk), partial TP qty = ceil(3/2) = 2.
  const threeContracts = candleStop('buy', { quantity: 3, candle: { time: 1700000000, high: 7502, low: 7498, tickSize: 0.25, pointValue: 5 } });
  assert.equal(threeContracts.stopLoss, 7489);
  assert.equal(threeContracts.takeProfit, 7529.5);
  assert.equal(threeContracts.takeProfitQty, 2);
  const rThree = await f.run(threeContracts);
  assert.equal(rThree.verified, true);
  assert.equal(f.calls.at(-1).qty, 2);
});
test('native linked stop child verifies entry protection and still places separate partial TP limit', async () => {
  const f = fixture({ childStop: true });
  const res = await f.run(candleStop());
  assert.equal(res.verified, true);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].stopLoss, res.stopLoss);
  assert.equal(f.calls[0].takeProfit, undefined);
  assert.equal(f.calls[1].type, 1);
  assert.equal(f.calls[1].side, -1);
  assert.equal(f.calls[1].qty, 2);
  assert.equal(f.calls[1].limitPrice, res.takeProfit);
});
test('an acknowledged entry without verified SL or unverified partial TP blocks the next queued entry', async () => {
  await Promise.all([
    { flag: { omitReadbackStop: true }, expectedCalls: 1 },
    { flag: { omitReadbackTpLimit: true }, expectedCalls: 2 },
  ].map(async ({ flag, expectedCalls }) => {
    const f = fixture(flag), q = new OrderButtonQueue();
    const result = await q.enqueue({ ...candleStop(), id: 'bracket-one' }, r => f.run(r));
    assert.equal(result.verified, false); assert.equal(result.uncertain, true);
    assert.match(result.error, /stop.loss|partial TP|protection/i); assert.equal(q.blocked, true);
    await assert.rejects(q.enqueue({ ...candleStop(), id: 'bracket-two' }, r => f.run(r)));
    assert.equal(f.calls.length, expectedCalls);
  }));
});
test('partial TP limit rejection or transport failure reports entry ID and handles queue state safely', async () => {
  const rejected = fixture({ rejectTpLimit: true, facadeFailureMessage: 'Margin limit reached' });
  const q1 = new OrderButtonQueue();
  const r1 = await q1.enqueue({ ...candleStop(), id: 'tp-rej' }, r => rejected.run(r));
  assert.equal(r1.submitted, true);
  assert.ok(r1.id);
  assert.equal(r1.verified, false);
  assert.equal(r1.takeProfitRejected, true);
  assert.equal(r1.uncertain, false);
  assert.match(r1.error, /partial TP limit rejected.*Margin limit reached/i);
  assert.equal(q1.blocked, false);

  const tpStatusRejected = fixture({ tpOrderStatus: 5, orderMessage: 'Limit rejected' });
  const r2 = await tpStatusRejected.run(candleStop());
  assert.equal(r2.submitted, true);
  assert.equal(r2.takeProfitRejected, true);
  assert.equal(r2.uncertain, false);

  const tpTransportErr = fixture({ throwsOnTpLimit: true });
  const q3 = new OrderButtonQueue();
  const r3 = await q3.enqueue({ ...candleStop(), id: 'tp-err' }, r => tpTransportErr.run(r));
  assert.equal(r3.submitted, true);
  assert.equal(r3.uncertain, true);
  assert.equal(q3.blocked, true);
});
for (const [side, direction] of [['buy', 1], ['sell', -1]]) {
  test(side + ' stop adds only the entry and preserves the existing stop without placing a partial TP', async () => {
    const positions = [{ symbol: policy.symbol, side: direction, qty: 2 }];
    const f = fixture({ positions, supportBrackets: false });
    const original = Object.freeze({ id: 'existing-stop', symbol: policy.symbol, side: -direction, qty: 2, type: 3, status: 6, stopPrice: 7600 });
    f.orders.push(original);
    for (const quantity of [1, 2, 3, 4]) {
      const r = candleStop(side, { quantity });
      const result = await f.run(r);
      assert.equal(result.verified, true);
      assert.equal(result.uncertain, false);
      assert.equal(result.scaleIn, true);
      assert.equal('stopLoss' in result, false);
      assert.equal('takeProfit' in result, false);
      assert.equal('takeProfitQty' in result, false);
      const sent = f.calls.at(-1);
      assert.equal('stopLoss' in sent, false);
      assert.equal('takeProfit' in sent, false);
      assert.equal(sent.stopPrice, r.price);
      assert.equal(sent.qty, quantity);
      assert.equal(sent.side, direction);
    }
    assert.equal(f.calls.length, 4);
    assert.equal(f.orders[0], original);
    assert.equal(f.orders.length, 5);
    assert.equal(f.cancellations.length, 0);
  });

  test(side + ' stop keeps protection and partial TP for opposite, flat, other-contract and pending-only positions', async () => {
    const positions = [{ symbol: 'CME_MINI:MNQ1!', side: direction, qty: 4 }, { symbol: policy.symbol, side: -direction, qty: 2 }];
    const f = fixture({ positions });
    for (const qty of [2, 0]) {
      positions[1].qty = qty;
      const r = candleStop(side);
      const res = await f.run(r);
      assert.equal(res.stopLoss, r.stopLoss);
      assert.equal(res.takeProfit, r.takeProfit);
      assert.equal(res.takeProfitQty, 2);
      assert.equal(f.calls.at(-2).stopLoss, r.stopLoss);
      assert.equal(f.calls.at(-2).takeProfit, undefined);
      assert.equal(f.calls.at(-1).limitPrice, r.takeProfit);
      assert.equal(f.calls.at(-1).qty, 2);
      assert.equal(f.calls.at(-1).side, -direction);
    }
  });
}

test('scale-in status follows the resolved contract at execution, including returning to flat', async () => {
  const symbol = 'CME_MINI:MESH2027';
  const positions = [];
  const f = fixture({ positions, symbolMap: { [policy.symbol]: symbol } });
  const r = candleStop('buy', { brokerId: 'Paper', broker: policy.broker, account: policy.account, accountType: 'demo' });
  const execute = () => f.run(r, { mode: 'auto' });
  assert.equal((await execute()).stopLoss, r.stopLoss);
  positions.push({ symbol, side: 1, qty: 1 });
  assert.equal((await execute()).scaleIn, true);
  positions.pop();
  assert.equal((await execute()).stopLoss, r.stopLoss);
});

test('unknown or changing position state prevents candle stop submission', async () => {
  const long = { symbol: policy.symbol, side: 1, qty: 2 };
  for (const snapshots of [[null], [[{ ...long, side: undefined }]], [[long], []], [[], [long]]]) {
    const f = fixture();
    f.broker.positions = async () => snapshots.shift();
    await assert.rejects(f.run(candleStop()), /position/i);
    assert.equal(f.calls.length, 0);
  }
});

test('a scale-in rejects inherited brackets and flags unexpected linked stops or take-profits after submission', async () => {
  const positions = [{ symbol: policy.symbol, side: 1, qty: 1 }];
  const f = fixture({ positions, addBrackets: true });
  await assert.rejects(f.run(candleStop()), /defaults changed/);
  assert.equal(f.calls.length, 0);
  const fTp = fixture({ positions, addTakeProfit: true });
  await assert.rejects(fTp.run(candleStop()), /defaults changed/);
  assert.equal(fTp.calls.length, 0);
  const g = fixture({ positions, childStop: true, unexpectedChildStop: true });
  const result = await g.run(candleStop());
  assert.equal(result.uncertain, true);
  assert.match(result.error, /unexpected bracket/i);
  assert.equal(g.calls.length, 1);
});

for (const [name, r, options] of [
  ['missing protective stop', candleStop('buy', { stopLoss: undefined }), {}],
  ['missing take-profit', candleStop('buy', { takeProfit: undefined }), {}],
  ['wrong take-profit ratio', candleStop('buy', { takeProfit: 8500 }), {}],
  ['wrong partial take-profit quantity', candleStop('buy', { takeProfitQty: 4 }), {}],
  ['stop on the entry side', candleStop('buy', { stopLoss: 8001 }), {}],
  ['mismatched chart ticks', candleStop('buy', { candle: { time: 1700000000, high: 8000, low: 7500, tickSize: 1, pointValue: 5 } }), {}],
  ['mismatched chart point value', candleStop('buy', { candle: { time: 1700000000, high: 8000, low: 7500, tickSize: 0.25, pointValue: 2 } }), {}],
  ['bracket on a limit entry', candleStop('buy', { type: 'limit' }), {}],
  ['bracket on a crosshair entry', candleStop('buy', { priceSource: 'crosshair' }), {}],
  ['unsupported native brackets', candleStop(), { supportBrackets: false }],
  ['broker removes stop protection', candleStop(), { dropPreparedStop: true }],
  ['broker adds native take-profit to entry', candleStop(), { addTakeProfit: true }],
  ['broker mutates partial take-profit limit', candleStop(), { mutateTpLimit: true }],
]) test(name + ' is rejected before placing the entry', async () => {
  const f = fixture(options); await assert.rejects(f.run(r)); assert.equal(f.calls.length, 0);
});
test('non-positive calculated bracket prices are rejected before submission', async () => {
  // Low-priced equity ($10) with qty=1: $200 SL would be negative (-$189.98), so reject cleanly before broker submission.
  const f = fixture({ quotes: { bid: 9.5, ask: 9.6 }, pipSize: 0.01, pipValue: 0.01, symbolType: 'stock' });
  f.broker.symbolInfo = async () => ({ minTick: 0.01, pipSize: 0.01, pipValue: 0.01, type: 'stock', qty: { min: 1, max: 100, step: 1 } });
  const lowCandle = candleStop('buy', { quantity: 1, candle: { time: 1700000000, high: 10, low: 9.8, tickSize: 0.01, pointValue: 1 } });
  await assert.rejects(f.run(lowCandle), /non-positive/i);
  assert.equal(f.calls.length, 0);
});

for (const [name, r, options, p, error] of [
  ['wrong account', request(), { account: 'other-account' }, policy, /configured destination/],
  ['real broker in paper mode', request(), { brokerId: 'Webull', title: 'Paper Trading' }, policy, /simulator/],
  ['live activation missing', request(), { brokerId: 'Webull', title: 'Webull' }, { ...policy, broker: 'Webull', mode: 'live' }, /explicitly enabled/],
  ['stale captured price', request({ capturedAt: Date.now() - 10000 }), {}, policy, /expired/],
  ['inherited brackets', request(), { addBrackets: true }, policy, /defaults changed/],
  ['marketable buy', request({ price: 8000 }), {}, policy, /marketable/],
  ['triggered sell stop', request({ side: 'sell', type: 'stop', price: 8000 }), {}, policy, /marketable/],
]) test(name + ' is rejected before any submission', async () => {
  const f = fixture(options);
  await assert.rejects(f.run(r, p), error);
  assert.equal(f.calls.length, 0);
});

test('dry-run never places orders', async () => {
  const f = fixture();
  assert.equal((await f.run(request(), { ...policy, mode: 'dry-run' })).submitted, false);
  assert.equal(f.calls.length, 0);
});

test('unknown submission is reported and never automatically retried', async () => {
  const f = fixture({ throws: true });
  const result = await f.run(request());
  assert.equal(result.uncertain, true);
  assert.equal(f.calls.length, 1);
});

test('quantity supports arbitrary positive whole numbers, rejecting invalid sizes', () => {
  assert.equal(validateOrderRequest(request({ quantity: 17 })).quantity, 17);
  for (const quantity of [0, -1, 1.5, NaN, Infinity]) assert.throws(() => validateOrderRequest(request({ quantity })));
});

test('rapid distinct presses are serialized, snapshot their data, and deduplicate repeated IDs', async () => {
  const queue = new OrderButtonQueue();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const seen = [];
  const execute = async r => { await gate; seen.push(r.quantity); return { submitted: true }; };
  const r = { id: 'one', quantity: 1 };
  const a = queue.enqueue(r, execute);
  const duplicate = queue.enqueue(r, execute);
  const b = queue.enqueue({ id: 'two', quantity: 2 }, execute);
  r.quantity = 99;
  assert.equal(a, duplicate);
  release();
  await Promise.all([a, b]);
  assert.deepEqual(seen, [1, 2]);
  assert.equal(queue.pending, 0);
});

test('uncertain result blocks subsequent queued submissions', async () => {
  const queue = new OrderButtonQueue();
  let calls = 0;
  const execute = async () => { calls++; return { uncertain: true }; };
  await queue.enqueue({ id: 'a' }, execute);
  await assert.rejects(queue.enqueue({ id: 'b' }, execute), /outcome unknown/);
  assert.equal(calls, 1);
});

const replayPolicy = { ...policy, mode: 'replay', broker: 'Replay Broker', replaySession: 'replay-session' };
const replayRequest = overrides => request({ replaySession: 'replay-session', replayTime: 1700000000, ...overrides });
const replayOptions = { brokerId: 'REPLAYBROKER', title: 'Replay Broker', inReplay: true };

test('paused Replay reads adds from native positions with blank chart-host symbols', async () => {
  const widget = { id: () => 'right', model: () => ({ id: () => 'right-model', mainSeries: () => ({ symbol: () => policy.symbol }) }) };
  const f = fixture({ ...replayOptions, emptyReportSymbol: true, staleReplayCache: true, chartWidgets: [widget], positions: [{ side: -1, qty: 3 }] });
  const result = await f.run(replayRequest(candleStop('sell', { chartId: 'right' })), replayPolicy);
  assert.equal(result.verified, true);
  assert.equal(result.scaleIn, true);
  assert.equal('stopLoss' in f.calls[0], false);
  assert.equal(f.replayTransport.getAllChartsTradingData()[0].symbol, '');
});

test('two MES panes verify replay brackets when the native report omits its symbol', async () => {
  const widget = id => ({ id: () => id, model: () => ({ id: () => id + '-model', mainSeries: () => ({ symbol: () => policy.symbol }) }) });
  const f = fixture({ ...replayOptions, title: 'Replay Trading', emptyReportSymbol: true, chartWidgets: [widget('left'), widget('right')] });
  const p = { ...replayPolicy, broker: 'Replay Trading', charts: ['left', 'right'].map(id => ({ id, chartSymbol: policy.symbol, symbol: policy.symbol })) };
  const result = await f.run(replayRequest(candleStop('buy', { chartId: 'right' })), p);
  assert.equal(result.verified, true); assert.equal(result.uncertain, false);
  assert.equal(result.stopLoss, 7499.5); assert.equal(result.takeProfitQty, 2); assert.equal(f.calls.length, 2);
  assert.equal(f.replayTransport.getAllChartsTradingData()[0].symbol, '', 'Native report is not rewritten');
});

test('missing replay symbols are never inferred from an unrelated chart host', async () => {
  const f = fixture({ ...replayOptions, emptyReportSymbol: true, replayHostId: 'unknown-host', chartWidgets: [] });
  await assert.rejects(f.run(replayRequest(candleStop()), replayPolicy), /chart|host/i);
  assert.equal(f.calls.length, 0);
});

test('modern Replay acknowledges the candle stop bracket and separate partial TP limit through its native order store', async () => {
  const f = fixture({ ...replayOptions, title: 'Replay Trading', modernReplay: true, staleReplayCache: true, childStop: true });
  for (const side of ['buy', 'sell']) {
    const result = await f.run(replayRequest(candleStop(side)), { ...replayPolicy, broker: 'Replay Trading' });
    assert.equal(result.verified, true); assert.equal(result.uncertain, false);
    assert.equal(result.stopLoss, side === 'buy' ? 7499.5 : 8000.5);
    assert.equal(result.takeProfitQty, 2);
  }
  assert.equal(f.calls.length, 4);
});

test('paused Replay uses its current native order store despite stale facade cache', async () => {
  const f = fixture({ ...replayOptions, staleReplayCache: true });
  for (const side of ['buy', 'sell']) for (const type of ['limit', 'stop']) for (const quantity of [1, 2, 3, 4]) {
    const price = (side === 'buy' && type === 'limit') || (side === 'sell' && type === 'stop') ? 7500 : 8000;
    const result = await f.run(replayRequest({ side, type, quantity, price }), replayPolicy);
    assert.equal(result.verified, true);
  }
  assert.equal(f.orders.length, 16);
  assert.equal(new Set(f.orders.map(o => o.id)).size, 16);
  assert.ok(f.orders.every(o => o.status === 6));
});

for (const [name, options, r, p, error] of [
  ['replay stopped', { ...replayOptions, inReplay: false }, replayRequest(), replayPolicy, /active Replay Broker/],
  ['replay toolbar without a started session', { ...replayOptions, replayStarted: false }, replayRequest(), replayPolicy, /Start Replay/],
  ['new replay session', { ...replayOptions, session: 'new-session' }, replayRequest(), replayPolicy, /session changed/],
  ['queued press from a different session', replayOptions, replayRequest({ replaySession: 'old-session' }), replayPolicy, /session changed/],
  ['rewind after key press', { ...replayOptions, replayTime: 1699999900 }, replayRequest(), replayPolicy, /rewound/],
  ['Paper broker cannot receive Replay orders', { inReplay: true }, replayRequest(), { ...replayPolicy, broker: 'Paper Trading' }, /active Replay Broker/],
  ['Webull cannot receive Replay orders', { brokerId: 'WEBULL', title: 'Webull', inReplay: true }, replayRequest(), { ...replayPolicy, broker: 'Webull' }, /active Replay Broker/],
  ['Paper service cannot send while Replay is active', replayOptions, replayRequest(), { ...policy, broker: 'Replay Broker' }, /Replay is active/],
  ['historical quotes determine stop eligibility', { ...replayOptions, quotes: { bid: 7731, ask: 7731 } }, replayRequest({ type: 'stop', price: 7650 }), replayPolicy, /already triggered/],
]) test(name + ' is rejected without sending', async () => {
  const f = fixture(options);
  await assert.rejects(f.run(r, p), error);
  assert.equal(f.calls.length, 0);
});

const tradeStationPolicy = { ...policy, mode: 'broker-demo', broker: 'TradeStation', brokerId: 'TRADESTATION', accountType: 'demo' };
test('TradeStation demo accepts all four order types without cancelling prior orders', async () => {
  const f = fixture({ brokerId: 'TRADESTATION', title: 'TradeStation' });
  for (const side of ['buy', 'sell']) for (const type of ['limit', 'stop']) {
    const above = (side === 'buy') === (type === 'stop');
    assert.equal((await f.run(request({ side, type, price: above ? 8000 : 7500 }), tradeStationPolicy)).verified, true);
  }
  assert.equal(f.orders.length, 4);
});
test('TradeStation demo refuses a real account before submitting', async () => {
  const f = fixture({ brokerId: 'TRADESTATION', title: 'TradeStation', accountType: 'live' });
  await assert.rejects(f.run(request(), tradeStationPolicy), /account type changed/);
  assert.equal(f.calls.length, 0);
});
test('TradeStation live requires explicit activation and a live account', async () => {
  const livePolicy = { ...tradeStationPolicy, mode: 'live', accountType: 'live', allowLive: false };
  const f = fixture({ brokerId: 'TRADESTATION', title: 'TradeStation', accountType: 'live' });
  await assert.rejects(f.run(request(), livePolicy), /explicitly enabled/);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.run(request(), { ...livePolicy, allowLive: true })).verified, true);
});
test('TradeStation dry run validates without submitting', async () => {
  const f = fixture({ brokerId: 'TRADESTATION', title: 'TradeStation' });
  assert.equal((await f.run(request(), { ...tradeStationPolicy, mode: 'dry-run' })).submitted, false);
  assert.equal(f.calls.length, 0);
});
test('live routing refuses an unrelated adapter with the same title', async () => {
  const f = fixture({ brokerId: 'Other', title: 'TradeStation', accountType: 'live' });
  await assert.rejects(f.run(request(), { ...policy, mode: 'live', broker: 'TradeStation', allowLive: true }), /explicitly enabled/);
  assert.equal(f.calls.length, 0);
});

for (const [brokerId, title, accountType, inReplay] of [
  ['Paper', 'Paper Trading', 'demo', false],
  ['REPLAYBROKER', 'Replay Broker', 'demo', true],
  ['REPLAYBROKER', 'Replay Trading', 'demo', true],
  ['WEBULL', 'Webull', 'live', false],
  ['TRADESTATION', 'TradeStation', 'demo', false],
  ['TRADESTATION', 'TradeStation', 'live', false],
]) {
  test(`connected mode routes all 16 combinations to ${title} ${accountType}`, async () => {
    const f = fixture({ brokerId, title, accountType, inReplay, staleReplayCache: inReplay });
    const p = { ...policy, mode: 'connected', broker: title, brokerId, accountType, allowLive: true, replaySession: inReplay ? 'replay-session' : null };
    for (const side of ['buy', 'sell']) for (const type of ['limit', 'stop']) for (const quantity of [4, 3, 2, 1]) {
      const price = (side === 'buy') === (type === 'stop') ? 8000 : 7500;
      assert.equal((await f.run(replayRequest({ side, type, quantity, price }), p)).verified, true);
    }
    assert.equal(f.orders.length, 16);
  });
}
test('connected mode blocks account type changes and unsupported broker identities', async () => {
  const p = { ...policy, mode: 'connected', broker: 'TradeStation', brokerId: 'TRADESTATION', accountType: 'demo', allowLive: true };
  const live = fixture({ brokerId: 'TRADESTATION', title: 'TradeStation', accountType: 'live' });
  await assert.rejects(live.run(request(), p), /account type changed/);
  assert.equal(live.calls.length, 0);
  const other = fixture({ brokerId: 'Other', title: 'Other' });
  await assert.rejects(other.run(request(), { ...p, broker: 'Other', brokerId: 'Other' }), /Unsupported connected/);
  assert.equal(other.calls.length, 0);
});


test('transport failure uses only the pinned client and blocks later queued orders', async () => {
  const queue = new OrderButtonQueue();
  let dispatches = 0;
  const client = { Runtime: { evaluate: async () => { dispatches++; throw new Error('Pinned tab disconnected after dispatch'); } } };
  const first = await queue.enqueue({ ...request(), id: 'first' }, r => runOrder(r, policy, client));
  assert.equal(first.uncertain, true);
  assert.equal(first.submitted, null);
  assert.equal(queue.blocked, true);
  await assert.rejects(queue.enqueue({ ...request(), id: 'second' }, r => runOrder(r, policy, client)), /outcome unknown/);
  assert.equal(dispatches, 1, 'No retry or fallback client may receive the order');
});
test('runOrder requires a pinned client and surfaces known page validation errors', async () => {
  await assert.rejects(runOrder(request(), policy), /pinned chart client/);
  const client = { Runtime: { evaluate: async () => ({ exceptionDetails: { text: 'Quantity outside broker limits' } }) } };
  await assert.rejects(runOrder(request(), policy, client), /Quantity outside/);
});


test('a failed destination preflight never stops the existing service', async () => {
  let socketChecks = 0;
  const start = vm.runInNewContext(`(${serve.toString()})`, {
    selectOrderTarget: async () => { throw new Error('No active destination'); },
    waitForOrderTarget: select => select(),
    lstat: async () => { socketChecks++; throw new Error('Must not touch old service'); },
  });
  await assert.rejects(start({ mode: 'connected' }), /No active destination/);
  assert.equal(socketChecks, 0);
});
test('replacement waits for shutdown cleanup and keeps its new socket', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'tv-order-service-test-'));
  const path = join(folder, 'service.sock');
  const oldServer = net.createServer(socket => socket.end());
  let replacement;
  try {
    await new Promise(resolve => oldServer.listen(path, resolve));
    let release;
    const draining = new Promise(resolve => { release = resolve; });
    const stopped = closeOrderService(oldServer, () => draining);
    assert.ok((await lstat(path)).isSocket(), 'Old socket must remain while acknowledgement drains');
    release();
    await stopped;
    await assert.rejects(lstat(path), { code: 'ENOENT' });
    replacement = net.createServer(socket => socket.end('ready'));
    await new Promise(resolve => replacement.listen(path, resolve));
    const reply = await new Promise((resolve, reject) => {
      const c = net.createConnection(path); let text = '';
      c.on('error', reject); c.on('data', chunk => { text += chunk; }); c.on('end', () => resolve(text));
    });
    assert.equal(reply, 'ready');
    assert.ok((await lstat(path)).isSocket(), 'Old shutdown must not unlink the new socket');
  } finally {
    if (oldServer.listening) await new Promise(resolve => oldServer.close(resolve));
    if (replacement?.listening) await new Promise(resolve => replacement.close(resolve));
    await rm(folder, { recursive: true, force: true });
  }
});


const cancelRequest = () => ({ action: 'cancel-all', capturedAt: Date.now(), replaySession: 'replay-session', replayTime: 1700000000 });
for (const [name, options, p] of [
  ['Paper', {}, policy],
  ['Replay', { ...replayOptions, staleReplayCache: true }, replayPolicy],
  ['Webull', { brokerId: 'WEBULL', title: 'Webull', accountType: 'live' }, { ...policy, mode: 'connected', brokerId: 'WEBULL', broker: 'Webull', accountType: 'live', allowLive: true }],
  ['TradeStation', { brokerId: 'TRADESTATION', title: 'TradeStation' }, tradeStationPolicy],
]) {
  test(`cancel all on ${name} cancels pending orders across symbols without closing positions`, async () => {
    const f = fixture(options);
    f.orders.push({ id: 'a', symbol: 'MES', status: 6 }, { id: 'b', symbol: 'NQ', status: 3 }, { id: 'c', status: 4 }, { id: 'filled', status: 2 }, { id: 'cancelled', status: 1 });
    const result = await f.run(cancelRequest(), p);
    assert.equal(result.verified, true);
    assert.equal(result.cancelled, 3);
    assert.deepEqual(f.cancellations, ['a', 'b', 'c']);
    assert.equal(f.calls.length, 0, 'Must not create offsetting orders');
    assert.equal(f.orders.find(o => o.id === 'filled').status, 2);
  });
}
test('cancel all dry run and no-open-orders make no cancellation calls', async () => {
  const f = fixture();
  f.orders.push({ id: 'a', status: 6 });
  const result = await f.run(cancelRequest(), { ...policy, mode: 'dry-run' });
  assert.equal(result.wouldCancel, 1);
  assert.equal(result.submitted, false);
  assert.equal(f.cancellations.length, 0);
  f.orders.length = 0;
  assert.equal((await f.run(cancelRequest())).cancelled, 0);
});
test('cancel all stops if account changes during the batch', async () => {
  const f = fixture({ changeAccountOnCancel: true });
  f.orders.push({ id: 'a', status: 6 }, { id: 'b', status: 6 });
  const result = await f.run(cancelRequest());
  assert.equal(result.uncertain, true);
  assert.deepEqual(f.cancellations, ['a']);
});
test('cancel all reports orders that fill during cancellation accurately', async () => {
  const f = fixture({ fillOnCancel: true });
  f.orders.push({ id: 'a', status: 6 });
  const result = await f.run(cancelRequest());
  assert.equal(result.cancelled, 0);
  assert.equal(result.filledDuringCancel, 1);
  assert.equal(result.remaining, 0);
});
test('cancel all rejects stale requests before cancelling', async () => {
  const f = fixture();
  await assert.rejects(f.run({ ...cancelRequest(), capturedAt: Date.now() - 6000 }), /expired/);
  assert.equal(f.cancellations.length, 0);
});


test('F19 enqueues one cancel-all command without needing a chart cursor', () => {
  const listeners = new Map();
  const document = { body: {}, getElementById: () => null, hasFocus: () => true, visibilityState: 'visible', activeElement: null,
    addEventListener: (name, handler) => listeners.set(name, handler), removeEventListener: () => {} };
  const trading = { activeBroker: () => ({ metainfo: () => ({ id: 'Paper' }) }), linking: () => ({ value: () => ({ symbol: policy.symbol }) }) };
  const window = { addEventListener: () => {}, removeEventListener: () => {}, TradingViewApi: { _tradingService: { trading: () => trading } } };
  const install = vm.runInNewContext(`(${installKeys.toString()})`, { window, document, crypto: { randomUUID: () => 'cancel-key' } });
  install('connected', [4, 3, 2, 1], 'owner', 'Paper Trading');
  window.__tvOrderButtons.drain();
  const event = { code: 'F19', isTrusted: true, preventDefault: () => {}, stopImmediatePropagation: () => {} };
  listeners.get('keydown')(event);
  listeners.get('keydown')({ ...event, repeat: true });
  const messages = window.__tvOrderButtons.drain();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].request.action, 'cancel-all');
  assert.equal(messages[0].request.price, undefined);
});


test('launcher waits through hidden charts and selects only the identified active destination', async () => {
  let attempts = 0, clock = 0, announced = 0;
  const target = { id: 'intended-visible-tab' };
  const result = await waitForOrderTarget(async () => {
    attempts++;
    if (attempts < 3) throw new Error('No connected chart tab matches the requested execution mode');
    return target;
  }, { now: () => clock, pause: async () => { clock += 500; }, onWait: () => { announced++; } });
  assert.equal(result, target);
  assert.equal(attempts, 3);
  assert.equal(announced, 1);
});
test('launcher times out without guessing a hidden destination', async () => {
  let clock = 0;
  await assert.rejects(waitForOrderTarget(async () => { throw new Error('No connected chart tab matches the requested execution mode'); },
    { timeoutMs: 1000, now: () => clock, pause: async () => { clock += 500; } }), /Bring TradingView/);
});


function multiChartCaptureFixture(options = {}) {
  const listeners = new Map();
  const chart = (id, symbol, left, base) => {
    const proName = options.proNames?.[id];
    const series = { symbol: () => symbol, ...(options.useProSymbol && proName ? { proSymbol: () => proName } : {}),
      firstValue: () => 1, priceScale: () => ({ coordinateToPrice: y => base + y }),
      bars: () => ({ valueAt: index => options.bars?.[id]?.[index] ?? null }),
      symbolInfo: () => ({
        minmov: options.minmov ?? 25,
        pricescale: options.pricescale ?? 100,
        pointvalue: 'pointvalue' in options ? options.pointvalue : 5,
        ...(proName ? { pro_name: proName } : {}),
      }) };
    const pane = { state: () => ({ dataSources: () => [series] }), height: () => 500,
      canvasElement: () => ({ getBoundingClientRect: () => ({ left, right: left + 400, top: 0, bottom: 500, height: 500 }) }) };
    return { id: () => id, model: () => ({ mainSeries: () => series, timeScale: () => ({ width: () => options.timeWidth || 400, coordinateToIndex: x => Math.round(x / 10) }) }), paneWidgets: () => [pane] };
  };
  const charts = [chart('left', 'MNQ', 0, 20000), chart('right', 'MES', 500, 6000)];
  const document = { body: {}, getElementById: () => null, hasFocus: () => true, visibilityState: 'visible', activeElement: null,
    addEventListener: (name, handler) => listeners.set(name, handler), removeEventListener: () => {} };
  const trading = { activeBroker: () => ({ metainfo: () => ({ id: 'Paper' }) }), linking: () => ({ value: () => ({ symbol: 'MNQ' }) }) };
  const window = { addEventListener: () => {}, removeEventListener: () => {}, TradingViewApi: {
    _chartWidgetCollection: { getAll: () => charts }, _activeChartWidgetWV: { value: () => ({ _chartWidget: charts[0] }) },
    _tradingService: { trading: () => trading } } };
  const install = vm.runInNewContext(`(${installKeys.toString()})`, { window, document, Date, crypto: { randomUUID: () => 'hover' } });
  install('connected', [4, 3, 2, 1], 'owner', 'Paper Trading');
  const move = (x, y) => listeners.get('pointermove')({ isTrusted: true, clientX: x, clientY: y });
  return { capture: (x, y, side, type) => { move(x, y); return window.__tvOrderButtons.capture(true, side, type); },
    press: (x, y, code, ctrlKey = false, shiftKey = false) => {
      move(x, y);
      listeners.get('keydown')({ code, isTrusted: true, ctrlKey, shiftKey, preventDefault() {}, stopImmediatePropagation() {} });
      return window.__tvOrderButtons.drain().find(item => item.request)?.request;
    } };
}
test('cursor capture chooses the hovered chart, symbol and price scale without clicking it', () => {
  const f = multiChartCaptureFixture();
  const right = f.capture(600, 100);
  assert.equal(right.chartSymbol, 'MES');
  assert.equal(right.chartId, 'right');
  assert.equal(right.price, 6100);
  const left = f.capture(100, 200);
  assert.equal(left.chartSymbol, 'MNQ');
  assert.equal(left.price, 20200);
  assert.throws(() => f.capture(450, 100), /cursor over/);
});

test('highlighted candle prices all four shortcuts two ticks beyond its high or low, with $200 min SL and 2R TP on stops', () => {
  const f = multiChartCaptureFixture({ bars: { right: { 10: [1700000000, 7500, 7502, 7498, 7501] } } });
  const rules = [['F13', 'buy', 'limit', 7497.5], ['F14', 'buy', 'stop', 7502.5], ['F15', 'sell', 'limit', 7502.5], ['F16', 'sell', 'stop', 7497.5]];
  // MES (tick=0.25, pointValue=5): 4-point candle -> 2-tick span is 5 pts ($100 at qty 4, < $200 for all sizes 1..4).
  const expectedRiskPts = { 4: 10, 3: 13.5, 2: 20, 1: 40 };
  for (const [code, side, type, price] of rules) for (const [ctrl, shift, quantity] of [[false, false, 4], [false, true, 3], [true, false, 2], [true, true, 1]]) {
    const r = f.press(600, 100, code, ctrl, shift);
    assert.ok(r);
    assert.equal(r.side, side); assert.equal(r.type, type); assert.equal(r.quantity, quantity);
    assert.equal(r.price, price); assert.equal(r.priceSource, 'candle');
    const dist = expectedRiskPts[quantity];
    assert.equal(r.stopLoss, type === 'stop' ? (side === 'buy' ? price - dist : price + dist) : undefined);
    assert.equal(r.takeProfit, type === 'stop' ? (side === 'buy' ? price + dist * 2 : price - dist * 2) : undefined);
    assert.equal(r.takeProfitQty, type === 'stop' ? Math.ceil(quantity / 2) : undefined);
    assert.equal(r.candle.time, 1700000000); assert.equal(r.candle.pointValue, 5); assert.equal(r.chartId, 'right');
  }
  assert.equal(f.capture(600, 400, 'buy', 'stop').price, 7502.5);

  // Large candle where 2-tick span >= $200 for 4 contracts (15-point candle -> 16-point span = $320):
  const large = multiChartCaptureFixture({ bars: { right: { 10: [1700000000, 7500, 7515, 7500, 7512] } } });
  const r4 = large.press(600, 100, 'F14', false, false);
  assert.equal(r4.price, 7515.5);
  assert.equal(r4.stopLoss, 7499.5); // keeps 2-tick candle SL ($320)
  assert.equal(r4.takeProfit, 7547.5); // 2R = $640
  const r2 = large.press(600, 100, 'F14', true, false); // 2 contracts: 16 pts = $160 < $200 -> widens to 20 pts ($200)
  assert.equal(r2.stopLoss, 7495.5);
  assert.equal(r2.takeProfit, 7555.5);
});

test('empty chart space uses the cursor price for every order type without reusing a previous candle', () => {
  const f = multiChartCaptureFixture({ bars: { right: { 10: [1700000000, 7500, 7502, 7498, 7501] } } });
  f.capture(600, 100, 'buy', 'stop');
  for (const code of ['F13', 'F14', 'F15', 'F16']) {
    const r = f.press(700, 123, code);
    assert.equal(r.price, 6123); assert.equal(r.priceSource, 'crosshair');
    assert.equal(r.candle, undefined);
    assert.equal(r.stopLoss, undefined);
    assert.equal(r.takeProfit, undefined);
  }
});

test('candle buffers use the hovered symbol tick size and require point value for stop brackets', () => {
  const f = multiChartCaptureFixture({ minmov: 1, pricescale: 10, bars: { left: { 10: [1700000000, 100, 100.31, 99.89, 100] } } });
  assert.equal(f.capture(100, 300, 'buy', 'stop').price, 100.6);
  assert.equal(f.capture(100, 300, 'sell', 'stop').price, 99.6);
  const missingTick = multiChartCaptureFixture({ minmov: 0, bars: { right: { 10: [1700000000, 7500, 7502, 7498, 7501] } } });
  assert.throws(() => missingTick.capture(600, 100, 'buy', 'limit'), /tick size/);
  const missingPointValue = multiChartCaptureFixture({ pointvalue: undefined, bars: { right: { 10: [1700000000, 7500, 7502, 7498, 7501] } } });
  assert.throws(() => missingPointValue.capture(600, 100, 'buy', 'stop'), /point value/);
});

test('candle selection converts pointer X into the hovered pane canvas coordinates', () => {
  const f = multiChartCaptureFixture({ timeWidth: 800, bars: { right: { 20: [1700000000, 7500, 7502, 7498, 7501] } } });
  const r = f.capture(600, 100, 'buy', 'stop');
  assert.equal(r.chartId, 'right');
  assert.equal(r.price, 7502.5);
  assert.equal(r.priceSource, 'candle');
});


test('orders from a registered inactive chart use that chart symbol rather than last active chart', async () => {
  const widget = { id: () => 'right', model: () => ({ mainSeries: () => ({ symbol: () => 'CME_MINI:MNQ1!' }) }) };
  const f = fixture({ chartWidgets: [widget] });
  const p = { ...policy, charts: [
    { id: 'left', chartSymbol: policy.symbol, symbol: policy.symbol },
    { id: 'right', chartSymbol: 'CME_MINI:MNQ1!', symbol: 'CME_MINI:MNQ1!' },
  ] };
  const result = await f.run(request({ chartId: 'right', chartSymbol: 'CME_MINI:MNQ1!' }), p);
  assert.equal(result.verified, true);
  assert.equal(f.calls[0].symbol, 'CME_MINI:MNQ1!');
  await assert.rejects(f.run(request({ chartId: 'right', chartSymbol: 'CME_MINI:MNQ1!' }), { ...p, charts: [p.charts[0]] }), /not registered/);
  await assert.rejects(f.run(request({ chartId: 'missing' }), p), /layout changed/);
  assert.equal(f.calls.length, 1);
});
test('changing a registered chart symbol rejects a queued request before submission', async () => {
  const widget = { id: () => 'right', model: () => ({ mainSeries: () => ({ symbol: () => 'CHANGED' }) }) };
  const f = fixture({ chartWidgets: [widget] });
  await assert.rejects(f.run(request({ chartId: 'right' }), { ...policy, charts: [{ id: 'right', chartSymbol: policy.symbol, symbol: policy.symbol }] }), /Chart changed/);
  assert.equal(f.calls.length, 0);
});


test('modern Replay controller validates historical timestamp without the retired _replayApi', async () => {
  const f = fixture({ ...replayOptions, modernReplay: true, staleReplayCache: true });
  const result = await f.run(replayRequest(), replayPolicy);
  assert.equal(result.verified, true);
  assert.equal(f.calls.length, 1);
});


for (const [brokerId, brokerName, accountType] of [
  ['Paper', 'Paper Trading', 'demo'], ['WEBULL', 'Webull', 'live'],
  ['TRADESTATION', 'TradeStation', 'demo'], ['TRADESTATION', 'TradeStation', 'live'],
]) {
  test(`two-chart routing verifies every size/type on ${brokerName} ${accountType}`, async () => {
    const symbols = ['CME_MINI:MES1!', 'CME_MINI:MNQ1!'];
    const symbolMap = brokerId === 'Paper' ? {} : { [symbols[0]]: 'CME_MINI:MESZ2026', [symbols[1]]: 'CME_MINI:MNQZ2026' };
    const charts = symbols.map((symbol, i) => ({ id: () => String(i), model: () => ({ mainSeries: () => ({ symbol: () => symbol }) }) }));
    const registered = symbols.map((chartSymbol, i) => ({ id: String(i), chartSymbol, symbol: symbolMap[chartSymbol] || chartSymbol }));
    const f = fixture({ brokerId, title: brokerName, accountType, symbolMap, chartWidgets: charts });
    const p = { ...policy, mode: 'connected', brokerId, broker: brokerName, accountType, allowLive: true, charts: registered };
    for (const ch of registered) for (const side of ['buy', 'sell']) for (const type of ['limit', 'stop']) for (const quantity of [4, 3, 2, 1]) {
      const price = (side === 'buy') === (type === 'stop') ? 8000 : 7500;
      const result = await f.run(request({ chartId: ch.id, chartSymbol: ch.chartSymbol, side, type, quantity, price }), p);
      assert.equal(result.verified, true);
      assert.equal(result.symbol, ch.symbol);
      assert.equal(f.calls.at(-1).symbol, ch.symbol);
      assert.equal(f.calls.at(-1).qty, quantity);
    }
    assert.equal(f.calls.length, 32);
  });
}


test('explicit buying-power rejection permits the next smaller order without retrying the rejected one', async () => {
  const f = fixture({ facadeRejects: true });
  const queue = new OrderButtonQueue();
  const originalTransport = f.broker._brokerConnection.placeOrder;
  const rejected = await queue.enqueue({ ...request({ quantity: 4 }), id: 'too-large' }, r => f.run(r));
  assert.equal(f.broker._brokerConnection.placeOrder, originalTransport, 'Temporary observer must be restored');
  assert.equal(rejected.rejected, true);
  assert.equal(rejected.submitted, false);
  assert.equal(rejected.uncertain, false);
  assert.equal(queue.blocked, false);
  const smaller = await queue.enqueue({ ...request({ quantity: 3 }), id: 'smaller' }, r => f.run(r));
  assert.equal(smaller.verified, true);
  assert.equal(f.orders.length, 1);
  assert.equal(f.orders[0].qty, 3);
});


test('a swallowed transport failure still blocks retries rather than assuming rejection', async () => {
  const f = fixture({ facadeRejects: true, facadeFailureMessage: 'Network connection lost' });
  const originalTransport = f.broker._brokerConnection.placeOrder;
  const result = await f.run(request({ quantity: 4 }));
  assert.equal(result.uncertain, true);
  assert.equal(result.rejected, undefined);
  assert.equal(f.broker._brokerConnection.placeOrder, originalTransport);
  assert.equal(f.orders.length, 0);
});


for (const message of ['Market is closed', 'Invalid stop price', 'Order size exceeds account limit', 'Instrument not permitted for this account', 'Short selling is not allowed', 'Required order field is missing', 'Price outside permitted range', 'Order rejected by risk controls']) {
  test(`broker rejection leaves shortcuts available: ${message}`, async () => {
    const f = fixture({ facadeRejects: true, facadeFailureMessage: message });
    const queue = new OrderButtonQueue();
    const result = await queue.enqueue({ ...request({ quantity: 4 }), id: 'rejected' }, r => f.run(r));
    assert.equal(result.rejected, true);
    assert.equal(result.error, message);
    assert.equal(queue.blocked, false);
    const next = await queue.enqueue({ ...request({ quantity: 3 }), id: 'next' }, r => f.run(r));
    assert.equal(next.verified, true);
    assert.equal(f.orders.length, 1);
  });
}
for (const details of [{ statusCode: 503 }, { code: 'ECONNRESET' }, { name: 'TypeError' }, { cause: new Error('Socket closed') }]) {
  test(`system failure stays blocked: ${JSON.stringify(details)}`, async () => {
    const f = fixture({ facadeRejects: true, facadeFailureMessage: 'Order failed', facadeErrorDetails: details });
    const queue = new OrderButtonQueue();
    const result = await queue.enqueue({ ...request({ quantity: 4 }), id: 'unknown' }, r => f.run(r));
    assert.equal(result.uncertain, true);
    assert.equal(queue.blocked, true);
    assert.equal(f.orders.length, 0);
  });
}


test('accepted order read-back overrides a rejection-looking transport error', async () => {
  const f = fixture({ facadeRejects: true, facadeFailureMessage: 'Order rejected', acceptBeforeError: true });
  const result = await f.run(request({ quantity: 4 }));
  assert.equal(result.rejected, undefined);
  assert.equal(result.submitted, true);
  assert.equal(result.verified, true);
  assert.equal(result.id, 'accepted-despite-error');
  assert.equal(f.orders.length, 1);
});
test('explicit rejected order status does not latch the queue and retains broker error', async () => {
  const f = fixture({ orderStatus: 5, orderMessage: 'Order rejected by exchange' });
  const queue = new OrderButtonQueue();
  const result = await queue.enqueue({ ...request(), id: 'rejected-status' }, r => f.run(r));
  assert.equal(result.rejected, true);
  assert.equal(result.error, 'Order rejected by exchange');
  assert.equal(queue.blocked, false);
});

test('auto mode routes dynamically across Paper, Replay, and Webull Live without startup pinning', async () => {
  const autoPolicy = { mode: 'auto', allowLive: true };
  // Paper Trading demo with a newly-selected symbol
  const paper = fixture({ brokerId: 'Paper', title: 'Paper Trading', account: 'p-1', accountType: 'demo', symbolMap: { 'CME_MINI:MNQ1!': 'CME_MINI:MNQH2027' } });
  const chartWidget = { id: () => 'pane-1', model: () => ({ id: () => 'model-1', mainSeries: () => ({ symbol: () => 'CME_MINI:MNQ1!' }) }) };
  const paperMulti = fixture({ brokerId: 'Paper', title: 'Paper Trading', account: 'p-1', accountType: 'demo', chartWidgets: [chartWidget], symbolMap: { 'CME_MINI:MNQ1!': 'CME_MINI:MNQH2027' } });
  const r1 = await paperMulti.run(request({ chartId: 'pane-1', chartSymbol: 'CME_MINI:MNQ1!', brokerId: 'Paper', broker: 'Paper Trading', account: 'p-1', accountType: 'demo' }), autoPolicy);
  assert.equal(r1.verified, true);
  assert.equal(r1.symbol, 'CME_MINI:MNQH2027');

  // Replay Broker demo with blank native report symbol resolved dynamically from hostId
  const replayWidget = { id: () => 'pane-r', model: () => ({ id: () => 'right-model', mainSeries: () => ({ symbol: () => 'CME_MINI:MES1!' }) }) };
  const replay = fixture({ brokerId: 'REPLAYBROKER', title: 'Replay Broker', account: 'r-1', accountType: 'demo', inReplay: true, emptyReportSymbol: true, replayHostId: 'right-model', chartWidgets: [replayWidget], symbolMap: { 'CME_MINI:MES1!': 'CME_MINI:MESH2027' } });
  const r2 = await replay.run(candleStop('buy', { chartId: 'pane-r', chartSymbol: 'CME_MINI:MES1!', brokerId: 'REPLAYBROKER', broker: 'Replay Broker', account: 'r-1', accountType: 'demo', replaySession: 'replay-session', replayTime: 1700000000 }), autoPolicy);
  assert.equal(r2.verified, true);
  assert.equal(r2.symbol, 'CME_MINI:MESH2027');

  // Webull live when allowed and unlocked
  const live = fixture({ brokerId: 'WEBULL', title: 'Webull', account: 'w-live', accountType: 'live' });
  const r3 = await live.run(request({ brokerId: 'WEBULL', broker: 'Webull', account: 'w-live', accountType: 'live', liveLocked: false }), autoPolicy);
  assert.equal(r3.verified, true);
  assert.equal(paper.calls.length, 0);
});

test('auto mode blocks live orders when liveLocked is true or account changed mid-flight', async () => {
  const autoPolicy = { mode: 'auto', allowLive: true };
  const live = fixture({ brokerId: 'WEBULL', title: 'Webull', account: 'w-live', accountType: 'live' });
  await assert.rejects(live.run(request({ brokerId: 'WEBULL', broker: 'Webull', account: 'w-live', accountType: 'live', liveLocked: true }), autoPolicy), /explicitly enabled/);
  await assert.rejects(live.run(request({ brokerId: 'WEBULL', broker: 'Webull', account: 'other-acct', accountType: 'live', liveLocked: false }), autoPolicy), /configured destination/);
  assert.equal(live.calls.length, 0);
});

test('delayed CME_MINI_DL and BATS feed aliases resolve via proSymbol/pro_name for Sell Limit and Sell Stop on the last candle', async () => {
  // Capture from a delayed-feed 2m MES pane (high 7670.25, low 7665.25, close 7666.75)
  const capFixture = multiChartCaptureFixture({
    proNames: { left: 'NASDAQ:NTSK', right: 'CME_MINI:MES1!' },
    useProSymbol: true,
    bars: { right: { 10: [1793635440, 7667.25, 7670.25, 7665.25, 7666.75] } },
  });
  const sellLimitReq = capFixture.press(600, 100, 'F18', true, false); // 2 contracts Sell Limit
  const sellStopReq = capFixture.press(600, 100, 'F16', false, false); // 4 contracts Sell Stop
  assert.equal(sellLimitReq.chartSymbol, 'CME_MINI:MES1!');
  assert.equal(sellLimitReq.price, 7670.75);
  assert.equal(sellStopReq.chartSymbol, 'CME_MINI:MES1!');
  assert.equal(sellStopReq.price, 7664.75);
  // 5-point MES candle (2-tick span = 6 pts = $120 for 4 contracts < $200) -> widened to 10 pts ($200) SL and 20 pts ($400) TP
  assert.equal(sellStopReq.stopLoss, 7674.75);
  assert.equal(sellStopReq.takeProfit, 7644.75);

  // Replay Broker only tracks live replay quotes (7666.75) and orders under canonical CME_MINI:MES1!,
  // while CME_MINI_DL:MES1! would return stale quotes (7683.5) and drop orders.
  const delayedReplayWidget = {
    id: () => 'right',
    model: () => ({
      id: () => 'right-model',
      mainSeries: () => ({
        symbol: () => 'CME_MINI_DL:MES1!',
        proSymbol: () => 'CME_MINI:MES1!',
        symbolInfo: () => ({ pro_name: 'CME_MINI:MES1!' }),
      }),
    }),
  };
  const replay = fixture({
    ...replayOptions,
    title: 'Replay Trading',
    quotes: { bid: 7666.75, ask: 7666.75 },
    emptyReportSymbol: true,
    replayHostId: 'right-model',
    chartWidgets: [delayedReplayWidget],
  });
  const origQuotes = replay.broker.quotesSnapshot;
  replay.broker.quotesSnapshot = async sym => (sym === 'CME_MINI_DL:MES1!' ? { bid: 7683.5, ask: 7683.5 } : origQuotes(sym));

  const autoPolicy = { mode: 'auto', allowLive: true };
  const autoMeta = { brokerId: 'REPLAYBROKER', broker: 'Replay Trading', account: 'demo-account', accountType: 'demo', replaySession: 'replay-session', replayTime: 1700000000 };

  const limRes = await replay.run({ ...sellLimitReq, ...autoMeta }, autoPolicy);
  assert.equal(limRes.verified, true);
  assert.equal(limRes.uncertain, false);
  assert.equal(limRes.symbol, 'CME_MINI:MES1!');
  assert.equal(limRes.price, 7670.75);

  const stopRes = await replay.run({ ...sellStopReq, ...autoMeta }, autoPolicy);
  assert.equal(stopRes.verified, true);
  assert.equal(stopRes.uncertain, false);
  assert.equal(stopRes.symbol, 'CME_MINI:MES1!');
  assert.equal(stopRes.price, 7664.75);
  assert.equal(stopRes.stopLoss, 7674.75);
  assert.equal(stopRes.takeProfit, 7644.75);

  // Equity BATS feed alias on TradeStation resolves via symbolInfo().pro_name without proSymbol()
  const batsWidget = {
    id: () => 'left',
    model: () => ({
      id: () => 'left-model',
      mainSeries: () => ({
        symbol: () => 'BATS:NTSK',
        symbolInfo: () => ({ pro_name: 'NASDAQ:NTSK' }),
      }),
    }),
  };
  const ts = fixture({ brokerId: 'TRADESTATION', title: 'TradeStation', account: 'ts-demo', accountType: 'demo', quotes: { bid: 38.78, ask: 38.80 }, chartWidgets: [batsWidget] });
  const origSymInfo = ts.broker.symbolInfo;
  ts.broker.symbolInfo = async sym => {
    if (sym === 'BATS:NTSK') throw new Error('Symbol BATS:NTSK not mapped.');
    return origSymInfo(sym);
  };
  const eqCap = multiChartCaptureFixture({ proNames: { left: 'NASDAQ:NTSK' } }).capture(100, 100);
  assert.equal(eqCap.chartSymbol, 'NASDAQ:NTSK');
  const tsRes = await ts.run(request({ chartId: 'left', chartSymbol: eqCap.chartSymbol, side: 'sell', type: 'limit', price: 39.25, brokerId: 'TRADESTATION', broker: 'TradeStation', account: 'ts-demo', accountType: 'demo' }), autoPolicy);
  assert.equal(tsRes.verified, true);
  assert.equal(tsRes.symbol, 'NASDAQ:NTSK');
});

test('buildLaunchAgentPlist produces a valid always-on macOS LaunchAgent', () => {
  const xml = buildLaunchAgentPlist({ nodePath: '/usr/local/bin/node', scriptPath: '/tmp/order-buttons.mjs', extraArgs: ['--lock-live'], logPath: '/tmp/order.log' });
  assert.match(xml, new RegExp(`<string>${DAEMON_LABEL}</string>`));
  assert.match(xml, /<string>serve<\/string>/);
  assert.match(xml, /<string>--auto<\/string>/);
  assert.match(xml, /<string>--lock-live<\/string>/);
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/);
});

test('buildSystemdUnit produces a valid always-on Linux systemd user service', () => {
  const unit = buildSystemdUnit({ nodePath: '/home/u/.nvm/node', scriptPath: '/home/u/repo/scripts/order-buttons.mjs', workingDir: '/home/u/repo', envFile: '.env', extraArgs: ['--lock-live'] });
  assert.match(unit, /WorkingDirectory=\/home\/u\/repo/);
  assert.match(unit, /ExecStart=\/home\/u\/\.nvm\/node --env-file=\.env \/home\/u\/repo\/scripts\/order-buttons\.mjs serve --auto --lock-live/);
  assert.match(unit, /Restart=always/);
  assert.match(unit, /WantedBy=default\.target/);
});
