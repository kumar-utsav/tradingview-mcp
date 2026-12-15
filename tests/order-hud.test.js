import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { installOrderHud } from '../src/core/order-hud.js';

function createHudHarness({ modern = true, isReplayStarted = true, isAutoplayStarted = false, hasExecutions = false, initialSec = 1788787799, onSelectDate } = {}) {
  const elementsById = new Map();
  const docListeners = new Map();
  const winListeners = new Map();

  function makeEl(tag) {
    const listeners = new Map();
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      _textContent: '',
      get textContent() { return el._textContent; },
      set textContent(v) { el._textContent = String(v); if (v === '') children.length = 0; },
      title: '',
      value: '',
      type: '',
      disabled: false,
      style: {},
      children,
      offsetWidth: 248,
      offsetHeight: 124,
      parentNode: null,
      append(...nodes) {
        for (const n of nodes) {
          n.parentNode = el;
          children.push(n);
          if (n.id) elementsById.set(n.id, n);
        }
      },
      appendChild(n) {
        el.append(n);
        return n;
      },
      remove() {
        if (el.id) elementsById.delete(el.id);
        if (el.parentNode) {
          const idx = el.parentNode.children.indexOf(el);
          if (idx >= 0) el.parentNode.children.splice(idx, 1);
          el.parentNode = null;
        }
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (list) listeners.set(type, list.filter(f => f !== fn));
      },
      dispatch(type, evt = {}) {
        for (const fn of listeners.get(type) || []) fn({ stopPropagation() {}, preventDefault() {}, stopImmediatePropagation() {}, target: el, ...evt });
      },
      getBoundingClientRect() {
        return { left: 68, top: 400, right: 300, bottom: 432, width: 232, height: 32 };
      },
      focus() {},
      closest() { return null; },
      matches() { return false; },
    };
    return el;
  }

  const head = makeEl('head');
  const body = makeEl('body');
  const state = {
    started: isReplayStarted,
    autoplay: isAutoplayStarted,
    hasExecutions,
    currentSec: initialSec,
    lastBarSec: initialSec - 119,
    selectCalls: [],
    toolbarCalls: 0,
    autoplayToggles: 0,
  };

  const chartWidget = {
    model: () => ({
      id: () => 'chart-1',
      mainSeries: () => ({
        isLoading: () => false,
        bars: () => ({ last: () => ({ value: [state.lastBarSec] }) }),
      }),
    }),
  };

  const controller = {
    isReplayStarted: () => ({ value: () => state.started }),
    isAutoplayStarted: () => ({ value: () => state.autoplay }),
    toggleAutoplay: async () => { state.autoplayToggles++; state.autoplay = !state.autoplay; },
    replayCurrentDate: () => ({ value: () => state.currentSec }),
    currentDate: () => ({ value: () => state.currentSec }),
    isReplayAvailable: () => ({ value: () => true }),
    replayAvailability: () => new Map([['chart-1', { isAvailable: true }]]),
    tradingUIController: () => ({ isTradingReplaySessionHasExecutions: () => state.hasExecutions }),
    showReplayToolbar: async () => { state.toolbarCalls++; },
    selectDate: async (...args) => {
      state.selectCalls.push(args);
      const tsMs = modern ? args[1] : args[0];
      if (onSelectDate) {
        onSelectDate(state, tsMs);
      } else {
        state.started = true;
        state.currentSec = Math.floor(tsMs / 1000) - 1;
        state.lastBarSec = Math.floor(tsMs / 1000) - 120;
      }
    },
  };

  const document = {
    head,
    body,
    activeElement: null,
    createElement: tag => makeEl(tag),
    getElementById: id => elementsById.get(id) || null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (list) docListeners.set(type, list.filter(f => f !== fn));
    },
  };

  const windowObj = {
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (list) winListeners.set(type, list.filter(f => f !== fn));
    },
    TradingViewApi: {
      _replayApi: modern ? null : controller,
      _loadReplayController: modern ? async () => ({ controller }) : undefined,
      _activeChartWidgetWV: { value: () => ({ _chartWidget: chartWidget }) },
      _tradingService: {
        trading: () => ({
          activeBroker: () => ({
            isConnected: () => true,
            metainfo: () => ({ id: 'REPLAYBROKER', title: 'Replay Trading' }),
            currentAccountType: () => 'demo',
          }),
          linking: () => ({ value: () => ({ symbol: 'CME_MINI:MES1!' }) }),
        }),
      },
    },
  };

  const context = vm.createContext({
    window: windowObj,
    document,
    localStorage: { getItem: () => null, setItem() {} },
    crypto: { randomUUID: () => 'uuid-1' },
    Intl,
    Date,
    Math,
    Number,
    JSON,
    Error,
    Promise,
    setTimeout: fn => { fn(); return 1; },
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
  });

  vm.runInContext(`(${installOrderHud.toString()})('test-owner', [4, 3, 2, 1], {})`, context);
  return { hud: windowObj.__tvOrderHud, windowObj, state, elementsById, dispose: () => windowObj.__tvOrderHud?.dispose() };
}

test('HUD Pacific wall time resolves 6:30 AM across PDT and PST and rejects invalid dates', () => {
  const { hud, dispose } = createHudHarness();
  try {
    // 2026-09-07 is PDT (UTC-7) -> 06:30 PT = 13:30 UTC
    assert.equal(hud.helpers.pacificWallTimeMs('2026-09-07', '06:30'), Date.parse('2026-09-07T13:30:00Z'));
    // 2026-12-14 is PST (UTC-8) -> 06:30 PT = 14:30 UTC
    assert.equal(hud.helpers.pacificWallTimeMs('2026-12-14', '06:30'), Date.parse('2026-12-14T14:30:00Z'));
    assert.throws(() => hud.helpers.pacificWallTimeMs('2026-02-30', '06:30'), /valid YYYY-MM-DD/);
  } finally {
    dispose();
  }
});

test('HUD shiftWeekday skips weekends in both directions', () => {
  const { hud, dispose } = createHudHarness();
  try {
    // 2026-09-07 is Monday -> previous weekday is Friday 2026-09-04
    assert.equal(hud.helpers.shiftWeekday('2026-09-07', -1), '2026-09-04');
    // 2026-09-04 is Friday -> next weekday is Monday 2026-09-07
    assert.equal(hud.helpers.shiftWeekday('2026-09-04', 1), '2026-09-07');
    assert.equal(hud.helpers.shiftWeekday('2026-09-08', 1), '2026-09-09');
  } finally {
    dispose();
  }
});

test('HUD jumpReplayTo630 selects exact 06:30 PT timestamp, pauses autoplay, and verifies landing right before 6:30', async () => {
  const { hud, state, dispose } = createHudHarness({ isAutoplayStarted: true });
  try {
    const res = await hud.jumpReplayTo630('2026-09-08');
    assert.equal(res.ok, true);
    assert.equal(state.autoplayToggles, 1);
    assert.equal(state.autoplay, false);
    assert.equal(state.toolbarCalls, 1);
    assert.equal(state.selectCalls.length, 1);
    assert.equal(state.selectCalls[0][1], Date.parse('2026-09-08T13:30:00Z'));
    assert.equal(res.currentMs, Date.parse('2026-09-08T13:29:59Z'));
  } finally {
    dispose();
  }
});

test('HUD jumpReplayTo630 requires confirmation click when replay session has executions', async () => {
  const { hud, state, dispose } = createHudHarness({ hasExecutions: true });
  try {
    const first = await hud.jumpReplayTo630('2026-09-08');
    assert.equal(first.ok, false);
    assert.equal(first.needsConfirm, true);
    assert.equal(state.selectCalls.length, 0);

    const second = await hud.jumpReplayTo630('2026-09-08');
    assert.equal(second.ok, true);
    assert.equal(state.selectCalls.length, 1);
  } finally {
    dispose();
  }
});

test('HUD openReplayPicker renders a 1-click calendar grid that jumps directly on day click', async () => {
  const { hud, state, elementsById, dispose } = createHudHarness({ modern: false, initialSec: 1788787799 });
  try {
    hud.openReplayPicker();
    const pop = elementsById.get('tv-order-hud-replay-pop');
    assert.ok(pop, 'calendar popover should open directly');
    const grid = pop.children.find(c => c.className === 'tv-hud-cal-grid');
    assert.ok(grid, 'calendar grid should be rendered immediately');
    const day10 = grid.children.find(c => c.className.includes('tv-hud-cal-day') && c.title === '2026-09-10 · 6:30 AM PT');
    assert.ok(day10, 'day button for 2026-09-10 should be present');
    day10.dispatch('click');
    await new Promise(r => setTimeout(r, 10));
    assert.equal(elementsById.get('tv-order-hud-replay-pop'), undefined, 'popover closes on day click');
    assert.equal(state.selectCalls.length, 1);
    assert.equal(state.selectCalls[0][0], Date.parse('2026-09-10T13:30:00Z'));
  } finally {
    dispose();
  }
});

test('HUD Capture button submits capture-backtest request, disables while busy, and resets via setCaptureBusy', () => {
  const { hud, windowObj, elementsById, dispose } = createHudHarness({ modern: false, initialSec: 1788787799 });
  try {
    const submitted = [];
    windowObj.__tvOrderButtons = { submit: req => submitted.push(req) };
    const captureBtn = elementsById.get('tv-order-hud-capture');
    assert.ok(captureBtn, 'Capture button should render in replay group');
    assert.equal(captureBtn.textContent, 'Capture');
    assert.equal(captureBtn.disabled, false);

    captureBtn.dispatch('click');
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].action, 'capture-backtest');
    assert.equal(submitted[0].date, '2026-09-07');
    assert.equal(captureBtn.disabled, true);
    assert.equal(captureBtn.textContent, 'Capturing…');

    // Second click while busy is ignored
    captureBtn.dispatch('click');
    assert.equal(submitted.length, 1);

    // Reset via host callback
    hud.setCaptureBusy(false);
    assert.equal(captureBtn.disabled, false);
    assert.equal(captureBtn.textContent, 'Capture');
  } finally {
    dispose();
  }
});
