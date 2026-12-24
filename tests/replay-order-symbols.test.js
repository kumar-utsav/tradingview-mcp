import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { installReplayOrderSymbols } from '../src/core/replay-order-symbols.js';

function fixture() {
  const data = { entry: 7676.25, stopLoss: 7686.25 };
  const report = { hostId: 'model-2', symbol: '', data };
  const original = () => [report];
  const transport = { getAllChartsTradingData: original };
  let refreshes = 0;
  const broker = { metainfo: () => ({ id: 'REPLAYBROKER' }), currentAccount: () => 'replay-account', currentAccountType: () => 'demo', _host: { ordersFullUpdate: () => { refreshes++; } }, _brokerConnection: { _brokerConnection: { currentAccountApi: () => ({ ordersCapability: { _transport: transport } }) } } };
  let active = broker, symbol = 'CME_MINI:MES1!';
  const widgets = ['1', '2'].map(id => ({ id: () => id, model: () => ({ id: () => 'model-' + id, mainSeries: () => ({ symbol: () => symbol }) }) }));
  const window = { TradingViewApi: { _tradingService: { trading: () => ({ activeBroker: () => active }) }, _chartWidgetCollection: { getAll: () => widgets } } };
  const install = vm.runInNewContext(`(${installReplayOrderSymbols.toString()})`, { window });
  const policy = { brokerId: 'REPLAYBROKER', account: 'replay-account', accountType: 'demo', charts: widgets.map(w => ({ id: w.id(), chartSymbol: symbol, symbol })) };
  return { install: (owner = 'owner') => install(owner, policy), window, report, transport, original, data, refreshes: () => refreshes, setSymbol: next => { symbol = next; }, setAccount: () => { active = { ...broker, currentAccount: () => 'another-account' }; } };
}

test('normal Replay UI reads fresh entry and SL prices from the exact MES pane', () => {
  const f = fixture();
  const uiRead = () => f.transport.getAllChartsTradingData().filter(r => r.symbol).map(r => ({ symbol: r.symbol, entry: r.data.entry, stopLoss: r.data.stopLoss }));
  assert.equal(uiRead().length, 0);
  assert.equal(f.install().installed, true);
  assert.equal(uiRead()[0].entry, 7676.25);
  f.data.entry = 7677; f.data.stopLoss = 7688.25;
  assert.equal(uiRead()[0].entry, 7677); assert.equal(uiRead()[0].stopLoss, 7688.25);
  assert.equal(f.report.symbol, ''); assert.equal(f.transport.getAllChartsTradingData()[0].data, f.data);
  assert.equal(f.refreshes(), 1);
});
test('unknown host and changed chart symbol are not guessed', () => {
  const f = fixture(); f.report.hostId = 'unknown'; f.install();
  assert.equal(f.transport.getAllChartsTradingData()[0].symbol, '');
  f.report.hostId = 'model-2'; f.setSymbol('CME_MINI:MNQ1!');
  assert.equal(f.transport.getAllChartsTradingData()[0].symbol, '');
});
test('known native symbols and unrelated accounts are left untouched', () => {
  const f = fixture(); f.report.symbol = 'NATIVE:SYMBOL'; f.install();
  assert.equal(f.transport.getAllChartsTradingData()[0], f.report);
  f.report.symbol = ''; f.setAccount();
  assert.equal(f.transport.getAllChartsTradingData()[0].symbol, '');
});
test('reinstallation does not stack wrappers, and shutdown restores the original feed', () => {
  const f = fixture(); f.install(); const wrapped = f.transport.getAllChartsTradingData;
  f.install(); assert.equal(f.transport.getAllChartsTradingData, wrapped); assert.equal(f.refreshes(), 1);
  f.install('new-owner'); assert.equal(f.window.__tvOrderReplaySymbols.ownerId, 'new-owner');
  f.window.__tvOrderReplaySymbols.dispose(); assert.equal(f.transport.getAllChartsTradingData, f.original);
  assert.equal(f.window.__tvOrderReplaySymbols, undefined);
});
test('cleanup does not overwrite a feed replaced by another owner', () => {
  const f = fixture(); f.install(); const replacement = () => [];
  f.transport.getAllChartsTradingData = replacement;
  f.window.__tvOrderReplaySymbols.dispose(); assert.equal(f.transport.getAllChartsTradingData, replacement);
});
test('auto mode resolves delayed CME_MINI_DL feed panes to their canonical proSymbol', async () => {
  const report = { hostId: 'model-delayed', symbol: '', data: { activeOrders: [] } };
  const transport = { getAllChartsTradingData: () => [report] };
  let refreshes = 0;
  const broker = {
    metainfo: () => ({ id: 'REPLAYBROKER' }),
    currentAccountType: () => 'demo',
    _host: { ordersFullUpdate: () => { refreshes++; } },
    _brokerConnection: { _brokerConnection: { currentAccountApi: () => ({ ordersCapability: { _transport: transport } }) } },
  };
  const widget = {
    id: () => '2',
    model: () => ({
      id: () => 'model-delayed',
      mainSeries: () => ({
        symbol: () => 'CME_MINI_DL:MES1!',
        proSymbol: () => 'CME_MINI:MES1!',
        symbolInfo: () => ({ pro_name: 'CME_MINI:MES1!' }),
      }),
    }),
  };
  const window = {
    TradingViewApi: {
      _tradingService: { trading: () => ({ activeBroker: () => broker, getActualSymbol: async sym => ({ symbol: sym }) }) },
      _chartWidgetCollection: { getAll: () => [widget] },
    },
  };
  const install = vm.runInNewContext(`(${installReplayOrderSymbols.toString()})`, { window });
  assert.equal(install('owner-auto', { mode: 'auto' }).installed, true);
  // First synchronous read kicks off async getActualSymbol resolution
  assert.equal(transport.getAllChartsTradingData()[0].symbol, '');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(transport.getAllChartsTradingData()[0].symbol, 'CME_MINI:MES1!');
  assert.ok(refreshes >= 2);
});
