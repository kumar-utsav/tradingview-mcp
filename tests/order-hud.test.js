import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { installOrderHud } from '../src/core/order-hud.js';

function createHudHarness({ modern = true, isReplayStarted = true, isAutoplayStarted = false, hasExecutions = false, initialSec = 1788787799, onSelectDate, layout } = {}) {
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
    querySelector: selector => selector === '.chart-toolbar.chart-controls-bar' ? layout?.bar : layout?.controls?.[selector],
    querySelectorAll: selector => selector === '.tv-floating-toolbar' ? layout?.tools || [] : layout?.axes || [],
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
    requestAnimationFrame: fn => fn(),
    getComputedStyle: el => ({ visibility: el.hidden ? 'hidden' : 'visible' }),
    ResizeObserver: layout && class {
      constructor(fn) { layout.resize = fn; }
      observe(el) { layout.observed.add(el); }
      disconnect() { layout.observed.clear(); }
    },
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
    localStorage: {
      getItem: key => layout?.[key.includes('favorites') ? 'favoritesMode' : 'saved'] || null,
      setItem(key, value) { if (layout) layout[key.includes('favorites') ? 'favoritesMode' : 'saved'] = value; },
    },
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
    setInterval: fn => { if (layout) layout.refresh = fn; return 1; },
    clearInterval() {},
  });

  vm.runInContext(`(${installOrderHud.toString()})('test-owner', [4, 3, 2, 1], {})`, context);
  return { hud: windowObj.__tvOrderHud, windowObj, winListeners, docListeners, state, elementsById, dispose: () => windowObj.__tvOrderHud?.dispose() };
}

test('cursor menu previews per-quantity SL and partial 2R TP limit and submits the selected quantity bracket', () => {
  const { windowObj, docListeners, elementsById, dispose } = createHudHarness();
  try {
    for (const candle of [true, false]) {
      const submitted = [];
      windowObj.__tvOrderButtons = {
        capture: (_, side, type, qty = 4) => {
          const risk = 40 / qty;
          return {
            chartSymbol: 'CME_MINI:MES1!', price: 7600, priceSource: candle ? 'candle' : 'crosshair',
            stopLoss: candle && type === 'stop' ? (side === 'buy' ? 7600 - risk : 7600 + risk) : undefined,
            takeProfit: candle && type === 'stop' ? (side === 'buy' ? 7600 + risk * 2 : 7600 - risk * 2) : undefined,
            takeProfitQty: candle && type === 'stop' ? Math.ceil(qty / 2) : undefined,
          };
        },
        submit: req => submitted.push(req),
      };
      for (const fn of docListeners.get('pointerdown')) fn({
        isTrusted: true, button: 0, altKey: true, shiftKey: true, clientX: 200, clientY: 100,
        preventDefault() {}, stopImmediatePropagation() {},
      });
      const [, stops] = elementsById.get('tv-order-hud-menu').children;
      assert.equal(stops.children[0].textContent, candle ? 'Stop · No new SL/TP when adding' : 'Stop');
      const previews = stops.children.slice(1).map(row => row.children[0].children[1].textContent);
      // Default preview shows the largest quantity (4 contracts: risk=10, TP=20 for 2 contracts)
      assert.deepEqual(previews, candle ? ['7600 · SL 7590 · TP 2 @ 7620', '7600 · SL 7610 · TP 2 @ 7580'] : ['7600', '7600']);
      if (candle) {
        const buyRow = stops.children[1];
        const buy1Btn = buyRow.children[1].children[0]; // sortedQtys = [1, 2, 3, 4]
        buy1Btn.dispatch('mouseenter');
        assert.equal(buyRow.children[0].children[1].textContent, '7600 · SL 7560 · TP 1 @ 7680');
        buy1Btn.dispatch('mouseleave');
        assert.equal(buyRow.children[0].children[1].textContent, '7600 · SL 7590 · TP 2 @ 7620');
        buy1Btn.dispatch('click');
        assert.equal(submitted.length, 1);
        assert.equal(submitted[0].quantity, 1);
        assert.equal(submitted[0].stopLoss, 7560);
        assert.equal(submitted[0].takeProfit, 7680);
        assert.equal(submitted[0].takeProfitQty, 1);
      }
    }
  } finally {
    dispose();
  }
});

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

test('HUD jumpReplayTo630 jumps immediately even when replay session has executions', async () => {
  const { hud, state, dispose } = createHudHarness({ hasExecutions: true });
  try {
    const res = await hud.jumpReplayTo630('2026-09-08');
    assert.equal(res.ok, true);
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

test('HUD shiftMonth moves by one month, clamps month-end, wraps years, and snaps weekends to an in-month weekday', () => {
  const { hud, dispose } = createHudHarness();
  try {
    const { shiftMonth } = hud.helpers;
    assert.equal(shiftMonth('2026-12-10', -1), '2026-11-10'); // Tue
    assert.equal(shiftMonth('2026-11-10', 1), '2026-12-10');  // Thu
    assert.equal(shiftMonth('2026-03-31', -1), '2026-02-27'); // Feb 28 2026 is Sat -> Fri Feb 27
    assert.equal(shiftMonth('2026-09-01', -1), '2026-08-03'); // Aug 1 2026 is Sat -> Mon Aug 3
    assert.equal(shiftMonth('2026-06-30', -1), '2026-05-29'); // May 30 2026 is Sat -> Fri May 29
    assert.equal(shiftMonth('2026-06-12', 1), '2026-07-13');  // Jul 12 2026 is Sun -> Mon Jul 13
    assert.equal(shiftMonth('2026-01-15', -1), '2025-12-15'); // Year wrap backward
    assert.equal(shiftMonth('2026-12-15', 1), '2027-01-15');  // Year wrap forward
  } finally {
    dispose();
  }
});

test('HUD prev/next month buttons jump replay to 6:30 AM PT one month back or forward', async () => {
  const { state, elementsById, dispose } = createHudHarness({ modern: false, initialSec: 1788787799 }); // 2026-09-07
  try {
    const prevMo = elementsById.get('tv-order-hud-prev-month');
    const nextMo = elementsById.get('tv-order-hud-next-month');
    assert.ok(prevMo && nextMo, 'prev/next month buttons should render');
    assert.equal(prevMo.textContent, '«');
    assert.equal(nextMo.textContent, '»');

    prevMo.dispatch('click');
    await new Promise(r => setTimeout(r, 300));
    assert.equal(state.selectCalls.length, 1);
    assert.equal(state.selectCalls[0][0], Date.parse('2026-08-07T13:30:00Z'));

    nextMo.dispatch('click');
    await new Promise(r => setTimeout(r, 300));
    assert.equal(state.selectCalls.length, 2);
    assert.equal(state.selectCalls[1][0], Date.parse('2026-09-07T13:30:00Z'));
  } finally {
    dispose();
  }
});

test('HUD follows the dates and lower panel, survives bar replacement and remembers undocking', () => {
  const layout = { observed: new Set(), saved: '{"left":417,"top":1329}', top: 800, dateRight: 398 };
  const makeBar = () => ({
    parentElement: {},
    getBoundingClientRect: () => ({ left: 56, right: 1390, width: 1334, top: layout.top, bottom: layout.top + 40, height: 40 }),
    querySelector: selector => selector === '[data-name="go-to-date"]' ? dateControl : null,
  });
  const dateControl = { parentElement: {}, getBoundingClientRect: () => ({ right: layout.dateRight, width: 38 }) };
  layout.bar = makeBar();
  const h = createHudHarness({ layout });
  const root = h.elementsById.get('tv-order-hud-root');
  const pill = h.elementsById.get('tv-order-hud-pill');
  pill.getBoundingClientRect = root.getBoundingClientRect = () => {
    const left = parseFloat(root.style.left), top = parseFloat(root.style.top);
    return { left, top, width: 460, height: 32, right: left + 460, bottom: top + 32 };
  };
  const move = (x, y) => {
    const { left, top } = pill.getBoundingClientRect();
    pill.dispatch('mousedown', { button: 0, clientX: left, clientY: top });
    for (const fn of h.winListeners.get('mousemove')) fn({ clientX: x, clientY: y });
    for (const fn of h.winListeners.get('mouseup')) fn();
  };
  try {
    assert.equal(root.style.top, '804px');
    assert.equal(root.style.left, '417px');
    assert.ok(layout.observed.has(layout.bar.parentElement));
    layout.top = 500;
    layout.dateRight = 230;
    layout.resize();
    assert.equal(root.style.top, '504px');
    assert.equal(root.style.left, '249px');
    layout.bar = makeBar();
    layout.top = 600;
    layout.refresh();
    assert.ok(layout.observed.has(layout.bar));
    assert.equal(root.style.top, '604px');
    move(300, 100);
    assert.equal(JSON.parse(layout.saved).docked, false);
    layout.refresh();
    assert.equal(root.style.top, '100px');
    move(500, 605);
    assert.equal(JSON.parse(layout.saved).docked, true);
    assert.equal(root.style.left, '249px');
    assert.equal(root.style.top, '604px');
  } finally {
    h.dispose();
  }
  assert.equal(layout.observed.size, 0);
});

test('docked HUD clears time, playback and drawing controls and returns beside the visible dates', () => {
  const rect = (left, top, width, height) => ({ getBoundingClientRect: () => ({ left, top, width, height, right: left + width, bottom: top + height }) });
  const dates = rect(360, 800, 38, 38);
  const controls = {
    '[data-name="go-to-date"]': dates,
    '[data-name="date-ranges-menu"]': rect(64, 800, 111, 38),
    '[data-name="replay-bottom-toolbar"]': rect(56, 751, 919, 49),
    '[data-name="time-zone-menu"]': rect(764, 800, 211, 38),
  };
  const layout = { observed: new Set(), controls, bar: { ...rect(56, 800, 919, 39), querySelector: key => controls[key] } };
  const h = createHudHarness({ layout });
  try {
    const root = h.elementsById.get('tv-order-hud-root');
    const pill = h.elementsById.get('tv-order-hud-pill');
    pill.getBoundingClientRect = rect(0, 0, 460, 32).getBoundingClientRect;
    h.windowObj.innerWidth = 1024;
    layout.resize();
    assert.equal(root.style.top, '713px');
    assert.equal(root.style.left, '286px');
    dates.hidden = true;
    layout.resize();
    assert.equal(root.style.left, '194px');
    assert.equal(root.style.top, '804px');
    layout.tools = [rect(500, 800, 230, 38)];
    layout.refresh();
    assert.equal(root.style.top, '713px');
    layout.tools = [];
    dates.hidden = false;
    h.windowObj.innerWidth = 2560;
    layout.bar.getBoundingClientRect = rect(56, 800, 2455, 39).getBoundingClientRect;
    controls['[data-name="time-zone-menu"]'] = rect(2300, 800, 211, 38);
    layout.resize();
    assert.equal(root.style.left, '417px');
    assert.equal(root.style.top, '804px');
  } finally {
    h.dispose();
  }
});

test('drawing favorites share the dock, stack at narrow widths and restore native dragging', () => {
  const layout = { observed: new Set(), top: 800, width: 1815 };
  const box = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const props = new Map();
  const grip = { closest: selector => selector === '.tv-floating-toolbar__drag' ? grip : null };
  const tools = {
    style: { setProperty: (k, v) => props.set(k, v), removeProperty: k => props.delete(k) },
    setAttribute: key => props.set(key, true), removeAttribute: key => props.delete(key), hasAttribute: key => props.has(key),
    contains: el => el === grip,
    getBoundingClientRect() {
      const max = parseFloat(props.get('--tv-fav-width')) || 746;
      return box(parseFloat(props.get('--tv-fav-left')) || 200, parseFloat(props.get('--tv-fav-top')) || 300,
        Math.min(746, max), max < 746 ? 76 : 38);
    },
  };
  layout.tools = [tools];
  layout.controls = {
    '.tv-favorited-drawings-toolbar__widget': { closest: () => tools },
    '[data-name="replay-bottom-toolbar"]': { getBoundingClientRect: () => box(56, layout.top - 49, layout.width, 49) },
    '[data-name="go-to-date"]': { getBoundingClientRect: () => box(360, layout.top, 38, 38) },
    '[data-name="time-zone-menu"]': { getBoundingClientRect: () => box(56 + layout.width - 210, layout.top, 210, 38) },
  };
  layout.bar = {
    getBoundingClientRect: () => box(56, layout.top, layout.width, 40),
    querySelector: key => layout.controls[key],
  };
  const h = createHudHarness({ layout });
  const root = h.elementsById.get('tv-order-hud-root');
  h.elementsById.get('tv-order-hud-pill').getBoundingClientRect = () => box(417, 804, 460, 32);
  const fire = (type, y) => {
    for (const fn of h.winListeners.get(type)) fn({ target: grip, pointerId: 1, preventDefault() {}, stopImmediatePropagation() {}, button: 0, clientX: 900, clientY: y });
  };
  try {
    h.windowObj.innerWidth = 1920;
    layout.resize();
    assert.ok(layout.observed.has(tools));
    assert.deepEqual(tools.getBoundingClientRect(), box(893, 801, 746, 38));
    layout.top = 650;
    layout.width = 1261;
    layout.resize();
    assert.equal(root.style.top, '654px');
    assert.equal(tools.getBoundingClientRect().bottom, 595);
    layout.axes = [{ getBoundingClientRect: () => box(56, 567, 1100, 34) }];
    layout.resize();
    assert.equal(tools.getBoundingClientRect().bottom, 561);
    layout.axes = [];
    layout.width = 663;
    h.windowObj.innerWidth = 768;
    layout.resize();
    assert.equal(root.style.top, '563px');
    assert.deepEqual(tools.getBoundingClientRect(), box(64, 481, 647, 76));
    layout.width = 1815;
    h.windowObj.innerWidth = 1920;
    layout.resize();
    assert.deepEqual(tools.getBoundingClientRect(), box(893, 651, 746, 38));
    fire('pointerdown', 660);
    fire('pointermove', 300);
    assert.equal(tools.style.top, '291px');
    fire('pointerup', 300);
    layout.refresh();
    assert.equal(layout.favoritesMode, 'floating');
    assert.equal(props.size, 0);
    assert.equal(root.className, 'docked');
    fire('pointerdown', 300);
    fire('pointermove', 660);
    fire('pointerup', 660);
    assert.equal(layout.favoritesMode, 'docked');
    assert.equal(tools.getBoundingClientRect().top, 651);
    delete layout.controls['.tv-favorited-drawings-toolbar__widget'];
    layout.refresh();
    assert.equal(props.size, 0);
    layout.controls['.tv-favorited-drawings-toolbar__widget'] = { closest: () => tools };
    layout.refresh();
    assert.equal(tools.getBoundingClientRect().top, 651);
  } finally {
    h.dispose();
  }
  assert.equal(props.size, 0);
  assert.equal(layout.observed.size, 0);
});

test('HUD clamps its position back into the viewport on window resize', () => {
  const { windowObj, winListeners, elementsById, dispose } = createHudHarness();
  try {
    const root = elementsById.get('tv-order-hud-root');
    root.style.left = '536px';
    root.style.top = '1290px';
    root.style.bottom = 'auto';
    windowObj.innerWidth = 1736;
    windowObj.innerHeight = 1054;
    for (const fn of winListeners.get('resize') || []) fn();
    assert.ok(parseFloat(root.style.top) <= 1054 - 32, `expected top to clamp inside 1054px height, got ${root.style.top}`);
    assert.equal(root.style.left, '536px');
  } finally {
    dispose();
  }
});

test('extractCaptureError preserves the real error message instead of stack trace frames', async () => {
  const { extractCaptureError } = await import('../scripts/order-buttons.mjs');
  assert.equal(
    extractCaptureError('Error: Replay filled-order report unavailable\n    at <anonymous>:14:58\n', ''),
    'Error: Replay filled-order report unavailable',
  );
  assert.equal(
    extractCaptureError('API /backtest/638/rr-metrics: 409\n', ''),
    'API /backtest/638/rr-metrics: 409',
  );
  assert.equal(
    extractCaptureError('(node:123) ExperimentalWarning: foo\nError: Boom\n    at bar (file:///x.mjs:1:2)\nNode.js v22.0.0\n', ''),
    'Error: Boom',
  );
});
