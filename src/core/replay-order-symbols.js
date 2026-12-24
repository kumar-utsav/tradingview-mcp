/* global window */

// Serialized into TradingView. Correct only missing report identity, never
// execution facts, prices, quantities, bracket relationships or broker commands.
export function installReplayOrderSymbols(ownerId, policy) {
  const isAuto = policy.mode === 'auto';
  if (!isAuto && policy.brokerId !== 'REPLAYBROKER') return { installed: false, applicable: false };
  const trading = window.TradingViewApi?._tradingService?.trading();
  const broker = trading?.activeBroker();
  const matchesPolicy = b => isAuto
    ? b?.metainfo?.().id === 'REPLAYBROKER' && b.currentAccountType?.() === 'demo'
    : b?.metainfo().id === policy.brokerId && String(b.currentAccount()) === policy.account && b.currentAccountType() === policy.accountType;
  if (!matchesPolicy(broker)) return { installed: false, applicable: false };
  const native = broker._brokerConnection?._brokerConnection?.currentAccountApi()?.ordersCapability;
  const transport = native?._transport;
  if (typeof transport?.getAllChartsTradingData !== 'function') return { installed: false, applicable: false };
  const previous = window.__tvOrderReplaySymbols;
  if (previous?.ownerId === ownerId && previous.isCurrent()) return { installed: true };
  previous?.dispose();
  const resolvedCache = new Map();
  const pendingResolutions = new Set();
  const seriesSymbol = s => s?.proSymbol?.() || s?.symbolInfo?.()?.pro_name || s?.symbol?.();
  const original = transport.getAllChartsTradingData;
  const descriptor = Object.getOwnPropertyDescriptor(transport, 'getAllChartsTradingData');
  const wrapped = function (...args) {
    const reports = original.apply(this, args);
    if (trading.activeBroker() !== broker || !matchesPolicy(broker)) return reports;
    const widgets = window.TradingViewApi._chartWidgetCollection?.getAll?.() || [];
    return reports.map(report => {
      if (report.symbol) return report;
      const chart = widgets.find(w => String(w.model().id()) === String(report.hostId));
      if (!chart) return report;
      const chartSymbol = seriesSymbol(chart.model().mainSeries());
      if (isAuto) {
        const cached = resolvedCache.get(chartSymbol);
        if (cached) return { ...report, symbol: cached };
        if (chartSymbol && !pendingResolutions.has(chartSymbol) && typeof trading.getActualSymbol === 'function') {
          pendingResolutions.add(chartSymbol);
          Promise.resolve(trading.getActualSymbol(chartSymbol)).then(res => {
            if (res?.symbol) {
              resolvedCache.set(chartSymbol, res.symbol);
              try { broker._host?.ordersFullUpdate?.(); } catch { /* ignore */ }
            }
          }).catch(() => {}).finally(() => { pendingResolutions.delete(chartSymbol); });
        }
        return report;
      }
      const pinned = policy.charts?.find(c => c.id === String(chart.id()) && c.chartSymbol === chartSymbol);
      return pinned?.symbol ? { ...report, symbol: pinned.symbol } : report;
    });
  };
  Object.defineProperty(transport, 'getAllChartsTradingData', { configurable: descriptor?.configurable ?? true, enumerable: descriptor?.enumerable ?? true, writable: descriptor?.writable ?? true, value: wrapped });
  window.__tvOrderReplaySymbols = {
    ownerId,
    isCurrent() {
      const current = trading.activeBroker();
      if (!matchesPolicy(current)) return true; // Never retarget an unrelated account.
      return current === broker && current._brokerConnection?._brokerConnection?.currentAccountApi()?.ordersCapability?._transport === transport && transport.getAllChartsTradingData === wrapped;
    },
    dispose() {
      if (transport.getAllChartsTradingData === wrapped) {
        if (descriptor) Object.defineProperty(transport, 'getAllChartsTradingData', descriptor);
        else delete transport.getAllChartsTradingData;
      }
      if (window.__tvOrderReplaySymbols?.ownerId === ownerId) delete window.__tvOrderReplaySymbols;
    },
  };
  // Ask TradingView to reread its normal order feed; this is a UI refresh, not
  // an order placement, modification or cancellation.
  try { broker._host?.ordersFullUpdate?.(); } catch { /* Normal feed updates will also refresh the chart. */ }
  return { installed: true };
}
