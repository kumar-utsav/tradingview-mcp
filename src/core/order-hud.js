/* global window, document, localStorage, crypto */

// Self-contained function serialized into TradingView tabs over CDP.
// Renders a compact draggable status pill, Replay 6:30 AM PT date switcher,
// and Shift+Option+Click cursor order menu that delegates order capture and
// submission to window.__tvOrderButtons.
export function installOrderHud(ownerId, quantities = [4, 3, 2, 1], options = {}) {
  if (!document.body) {
    document.addEventListener('DOMContentLoaded', () => installOrderHud(ownerId, quantities, options), { once: true });
    return;
  }
  window.__tvOrderHud?.dispose();
  document.getElementById('tv-order-hud-root')?.remove();
  document.getElementById('tv-order-hud-menu')?.remove();
  document.getElementById('tv-order-hud-replay-pop')?.remove();
  document.getElementById('tv-order-hud-style')?.remove();

  const STORAGE_POS = 'tv-order-hud-pos-v1';
  const STORAGE_FAVORITES = 'tv-order-hud-favorites-v1';
  let favoritesDocked = true;
  try { favoritesDocked = localStorage.getItem(STORAGE_FAVORITES) !== 'floating'; } catch { /* use default */ }
  const sortedQtys = [...quantities].sort((a, b) => a - b);
  let liveLocked = options.lockLive === true;
  let toastTimer = null;
  let activeMenu = null;
  let activeReplayPop = null;
  let cachedReplayCtrl = null;
  let loadingReplayCtrl = false;
  let currentReplayDateYmd = null;
  let replayBusy = false;
  let captureBusy = false;

  const PACIFIC_DT = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  });
  const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const unwrap = v => (v && typeof v === 'object' && typeof v.value === 'function') ? v.value() : v;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  const formatPacificParts = ms => {
    const out = {};
    for (const p of PACIFIC_DT.formatToParts(new Date(ms))) {
      if (p.type !== 'literal') out[p.type] = p.value;
    }
    return out;
  };
  const formatPacificDate = ms => {
    const p = formatPacificParts(ms);
    return `${p.year}-${p.month}-${p.day}`;
  };
  const formatPacificClock = ms => {
    const p = formatPacificParts(ms);
    return `${p.hour}:${p.minute}`;
  };
  const formatShortDate = ymd => {
    if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return '6:30 PT';
    const [, m, d] = ymd.split('-');
    return `${SHORT_MONTHS[Number(m) - 1] || m} ${Number(d)} · 6:30`;
  };
  const pacificWallTimeMs = (ymd, clock = '06:30') => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd || '') || new Date(`${ymd}T00:00:00Z`).toISOString().slice(0, 10) !== ymd) {
      throw new Error('Date must be a valid YYYY-MM-DD date');
    }
    const desired = Date.parse(`${ymd}T${clock}:00Z`);
    let candidate = desired;
    for (let i = 0; i < 4; i++) {
      const p = formatPacificParts(candidate);
      const wall = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
      if (wall === desired) return candidate;
      candidate += desired - wall;
    }
    throw new Error(`Could not resolve ${ymd} ${clock} in Pacific time`);
  };
  const shiftWeekday = (ymd, delta) => {
    const base = /^\d{4}-\d{2}-\d{2}$/.test(ymd || '') ? ymd : formatPacificDate(Date.now());
    const [y, m, d] = base.split('-').map(Number);
    const step = delta < 0 ? -1 : 1;
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    do {
      dt.setUTCDate(dt.getUTCDate() + step);
    } while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6);
    return dt.toISOString().slice(0, 10);
  };
  const shiftMonth = (ymd, delta) => {
    const base = /^\d{4}-\d{2}-\d{2}$/.test(ymd || '') ? ymd : formatPacificDate(Date.now());
    const [y, m, d] = base.split('-').map(Number);
    const step = delta < 0 ? -1 : 1;
    const totalMonths = y * 12 + (m - 1) + step;
    const ty = Math.floor(totalMonths / 12);
    const tm = ((totalMonths % 12) + 12) % 12 + 1;
    const lastDay = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
    let td = Math.min(d, lastDay);
    const dow = new Date(Date.UTC(ty, tm - 1, td, 12, 0, 0)).getUTCDay();
    if (dow === 6) td = td > 1 ? td - 1 : td + 2;
    else if (dow === 0) td = td < lastDay ? td + 1 : td - 2;
    return `${String(ty).padStart(4, '0')}-${String(tm).padStart(2, '0')}-${String(td).padStart(2, '0')}`;
  };

  const style = document.createElement('style');
  style.id = 'tv-order-hud-style';
  style.textContent = `
    #tv-order-hud-root {
      position: fixed; z-index: 999990; left: 68px; bottom: 52px;
      width: max-content; max-width: calc(100vw - 16px);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12px; color: #d1d4dc; user-select: none;
    }
    #tv-order-hud-pill {
      display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 5px 9px;
      background: rgba(19, 23, 34, 0.92); border: 1px solid rgba(120, 123, 134, 0.35);
      border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,0.45);
      backdrop-filter: blur(8px); cursor: grab;
    }
    #tv-order-hud-pill:active { cursor: grabbing; }
    .tv-hud-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
    .tv-hud-label { font-weight: 600; letter-spacing: 0.2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tv-hud-btn {
      background: rgba(42, 46, 57, 0.95); color: #d1d4dc; border: 1px solid rgba(120,123,134,0.3);
      border-radius: 5px; padding: 2px 7px; font-size: 11px; font-weight: 600; cursor: pointer;
    }
    .tv-hud-btn:hover { background: #363a45; color: #fff; }
    .tv-hud-btn.active { background: #2962ff; border-color: #2962ff; color: #fff; }
    .tv-hud-btn.danger { background: rgba(242, 54, 69, 0.18); border-color: rgba(242, 54, 69, 0.5); color: #ff6b78; }
    .tv-hud-btn.danger:hover { background: #f23645; color: #fff; }
    .tv-hud-btn.capture { background: rgba(8, 153, 129, 0.2); border-color: rgba(8, 153, 129, 0.55); color: #26d0b1; }
    .tv-hud-btn.capture:hover { background: #089981; color: #fff; }
    .tv-hud-btn:disabled { opacity: 0.5; cursor: wait; }
    .tv-hud-sep { width: 1px; height: 14px; background: rgba(120,123,134,0.35); margin: 0 1px; }
    #tv-order-hud-replay-group { display: none; flex-wrap: wrap; align-items: center; gap: 3px; }
    .tv-hud-step-btn { padding: 2px 6px; font-size: 12px; line-height: 1.1; }
    .tv-hud-date-btn { font-variant-numeric: tabular-nums; white-space: nowrap; }
    #tv-order-hud-replay-pop {
      position: fixed; z-index: 999999; width: 252px; padding: 10px;
      background: rgba(19, 23, 34, 0.98); border: 1px solid rgba(120, 123, 134, 0.45);
      border-radius: 10px; box-shadow: 0 12px 32px rgba(0,0,0,0.65);
      backdrop-filter: blur(10px);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12px; color: #d1d4dc; user-select: none;
    }
    .tv-hud-cal-nav {
      display: flex; align-items: center; justify-content: space-between; gap: 4px;
      margin-bottom: 8px;
    }
    .tv-hud-cal-selects { display: flex; align-items: center; gap: 4px; flex: 1; justify-content: center; }
    .tv-hud-cal-select {
      background: rgba(42, 46, 57, 0.95); color: #e0e3eb; border: 1px solid rgba(120,123,134,0.35);
      border-radius: 5px; padding: 2px 4px; font-size: 11.5px; font-weight: 600;
      font-family: inherit; cursor: pointer; color-scheme: dark;
    }
    .tv-hud-cal-select:focus { outline: none; border-color: #2962ff; }
    .tv-hud-cal-grid {
      display: grid; grid-template-columns: repeat(7, 1fr); gap: 2px;
      margin-bottom: 8px; text-align: center;
    }
    .tv-hud-cal-dow {
      font-size: 10px; font-weight: 600; color: #787b86; padding: 3px 0;
      text-transform: uppercase; letter-spacing: 0.3px;
    }
    .tv-hud-cal-day {
      background: transparent; border: 1px solid transparent; border-radius: 6px;
      color: #d1d4dc; font-size: 11.5px; font-weight: 500; padding: 5px 0;
      cursor: pointer; font-variant-numeric: tabular-nums; line-height: 1;
    }
    .tv-hud-cal-day:hover { background: rgba(41, 98, 255, 0.28); border-color: rgba(41, 98, 255, 0.6); color: #fff; }
    .tv-hud-cal-day.muted { color: #50535e; }
    .tv-hud-cal-day.wknd { color: #6a6d78; }
    .tv-hud-cal-day.today { border-color: rgba(120, 123, 134, 0.65); }
    .tv-hud-cal-day.selected { background: #2962ff; border-color: #2962ff; color: #fff; font-weight: 700; }
    .tv-hud-cal-foot {
      display: flex; align-items: center; justify-content: space-between; gap: 4px;
      padding-top: 7px; border-top: 1px solid rgba(120,123,134,0.22);
    }
    .tv-hud-cal-hint { font-size: 10px; color: #787b86; }
    .tv-hud-cal-actions { display: flex; gap: 4px; }
    #tv-order-hud-toast {
      display: none; margin-top: 6px; padding: 5px 9px; max-width: 340px;
      background: rgba(19, 23, 34, 0.95); border: 1px solid rgba(120, 123, 134, 0.4);
      border-radius: 6px; font-size: 11px; line-height: 1.35; color: #e0e3eb;
      box-shadow: 0 4px 14px rgba(0,0,0,0.45);
    }
    #tv-order-hud-toast.ok { border-color: rgba(8, 153, 129, 0.7); }
    #tv-order-hud-toast.err { border-color: rgba(242, 54, 69, 0.8); color: #ff8a93; }
    #tv-order-hud-root.docked #tv-order-hud-toast {
      position: absolute; bottom: calc(100% + 6px); left: 0; width: max-content;
    }
    .tv-floating-toolbar[data-tv-hud-favorites] {
      width: max-content !important; max-width: var(--tv-fav-width) !important; height: auto !important;
      left: var(--tv-fav-left) !important; top: var(--tv-fav-top) !important;
    }
    .tv-floating-toolbar[data-tv-hud-favorites] > .tv-floating-toolbar__widget-wrapper { height: auto; }
    .tv-floating-toolbar[data-tv-hud-favorites] .tv-floating-toolbar__content {
      flex: 0 1 auto; min-width: 0; height: auto; flex-wrap: wrap;
    }
    .tv-floating-toolbar[data-tv-hud-favorites="compact"] .tv-favorited-drawings-toolbar__widget {
      min-width: 28px !important; width: 28px !important;
    }
    #tv-order-hud-menu {
      position: fixed; z-index: 999999; min-width: 280px; padding: 9px 10px;
      background: rgba(19, 23, 34, 0.97); border: 1px solid rgba(120, 123, 134, 0.45);
      border-radius: 9px; box-shadow: 0 10px 30px rgba(0,0,0,0.6);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12px; color: #d1d4dc; user-select: none;
    }
    .tv-hud-menu-hdr {
      display: flex; justify-content: space-between; align-items: center; gap: 8px;
      padding-bottom: 6px; margin-bottom: 7px; border-bottom: 1px solid rgba(120,123,134,0.25);
      font-size: 11px; font-weight: 600; color: #b2b5be;
    }
    .tv-hud-section { margin-bottom: 8px; }
    .tv-hud-section:last-child { margin-bottom: 0; }
    .tv-hud-section-title {
      font-size: 10px; font-weight: 700; letter-spacing: 0.6px; text-transform: uppercase;
      color: #787b86; margin-bottom: 5px;
    }
    .tv-hud-order-group { margin-bottom: 6px; }
    .tv-hud-order-group:last-child { margin-bottom: 0; }
    .tv-hud-order-meta {
      display: flex; justify-content: space-between; align-items: center;
      font-size: 10.5px; color: #9598a1; margin-bottom: 3px; font-variant-numeric: tabular-nums;
    }
    .tv-hud-qty-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; }
    .tv-hud-order-btn {
      padding: 5px 4px; border-radius: 5px; border: 1px solid transparent;
      font-size: 11px; font-weight: 600; cursor: pointer; text-align: center; white-space: nowrap;
    }
    .tv-hud-order-btn.buy { background: rgba(8, 153, 129, 0.18); border-color: rgba(8, 153, 129, 0.5); color: #26d0b1; }
    .tv-hud-order-btn.buy:hover { background: #089981; color: #fff; }
    .tv-hud-order-btn.sell { background: rgba(242, 54, 69, 0.18); border-color: rgba(242, 54, 69, 0.5); color: #ff6b78; }
    .tv-hud-order-btn.sell:hover { background: #f23645; color: #fff; }
  `;
  document.head.appendChild(style);

  const root = document.createElement('div');
  root.id = 'tv-order-hud-root';
  // Old saved coordinates serve as a fallback until the chart bar mounts.
  let docked = true;
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_POS) || 'null');
    docked = saved?.docked !== false;
    if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
      root.style.left = Math.max(8, Math.min(window.innerWidth - 160, saved.left)) + 'px';
      root.style.top = Math.max(8, Math.min(window.innerHeight - 48, saved.top)) + 'px';
      root.style.bottom = 'auto';
    }
  } catch { /* ignore */ }

  const pill = document.createElement('div');
  pill.id = 'tv-order-hud-pill';
  pill.title = 'Drag to move · Drop on the bottom chart bar to dock · ⇧⌥+Click for orders · ⇧⌥D for Replay 6:30 AM PT';
  const dot = document.createElement('span');
  dot.className = 'tv-hud-dot';
  const label = document.createElement('span');
  label.className = 'tv-hud-label';
  const lockBtn = document.createElement('button');
  lockBtn.className = 'tv-hud-btn';
  lockBtn.style.display = 'none';
  lockBtn.title = 'Toggle Live order lock';

  const replayGroup = document.createElement('span');
  replayGroup.id = 'tv-order-hud-replay-group';
  const replaySep = document.createElement('span');
  replaySep.className = 'tv-hud-sep';
  const prevMonthBtn = document.createElement('button');
  prevMonthBtn.id = 'tv-order-hud-prev-month';
  prevMonthBtn.className = 'tv-hud-btn tv-hud-step-btn';
  prevMonthBtn.textContent = '«';
  prevMonthBtn.title = 'Previous month · 6:30 AM PT';
  const prevDayBtn = document.createElement('button');
  prevDayBtn.className = 'tv-hud-btn tv-hud-step-btn';
  prevDayBtn.textContent = '‹';
  prevDayBtn.title = 'Previous weekday · 6:30 AM PT';
  const dateBtn = document.createElement('button');
  dateBtn.id = 'tv-order-hud-replay-date';
  dateBtn.className = 'tv-hud-btn tv-hud-date-btn';
  dateBtn.textContent = '6:30 PT';
  dateBtn.title = 'Switch Replay date to 6:30 AM Pacific (⇧⌥D)';
  const nextDayBtn = document.createElement('button');
  nextDayBtn.className = 'tv-hud-btn tv-hud-step-btn';
  nextDayBtn.textContent = '›';
  nextDayBtn.title = 'Next weekday · 6:30 AM PT';
  const nextMonthBtn = document.createElement('button');
  nextMonthBtn.id = 'tv-order-hud-next-month';
  nextMonthBtn.className = 'tv-hud-btn tv-hud-step-btn';
  nextMonthBtn.textContent = '»';
  nextMonthBtn.title = 'Next month · 6:30 AM PT';
  const captureBtn = document.createElement('button');
  captureBtn.id = 'tv-order-hud-capture';
  captureBtn.className = 'tv-hud-btn capture';
  captureBtn.textContent = 'Capture';
  captureBtn.title = 'Capture & save Replay day to trading app';
  const setCaptureBusy = busy => {
    captureBusy = !!busy;
    captureBtn.disabled = captureBusy;
    captureBtn.textContent = captureBusy ? 'Capturing…' : 'Capture';
  };
  captureBtn.addEventListener('click', e => {
    e.stopPropagation();
    if (captureBusy || replayBusy) return;
    const api = window.__tvOrderButtons;
    if (!api?.submit) {
      toast('Order service link unavailable', 'err');
      return;
    }
    setCaptureBusy(true);
    toast(`Capturing ${currentReplayDateYmd || 'replay'} backtest…`, 'ok');
    api.submit({
      id: crypto.randomUUID(),
      action: 'capture-backtest',
      date: currentReplayDateYmd || null,
    });
  });
  replayGroup.append(replaySep, prevMonthBtn, prevDayBtn, dateBtn, nextDayBtn, nextMonthBtn, captureBtn);

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'tv-hud-btn danger';
  cancelBtn.textContent = 'Cancel All';
  cancelBtn.title = 'Cancel all pending orders (F19)';
  cancelBtn.addEventListener('click', e => {
    e.stopPropagation();
    const api = window.__tvOrderButtons;
    if (!api) return;
    try {
      const cap = api.capture(false);
      api.submit({ id: crypto.randomUUID(), action: 'cancel-all', ...cap });
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  pill.append(dot, label, lockBtn, replayGroup, cancelBtn);

  const toastEl = document.createElement('div');
  toastEl.id = 'tv-order-hud-toast';

  let drag = null;
  const chartBar = () => document.querySelector?.('.chart-toolbar.chart-controls-bar');
  // TradingView keeps both versions of the date control in the DOM. Hidden
  // controls still have a nonzero bounding box.
  const visibleRect = el => {
    if (!el || window.getComputedStyle?.(el).visibility === 'hidden') return null;
    const rect = el.getBoundingClientRect();
    return rect.width ? rect : null;
  };
  let bar, dateControl, favorites, favoritesDrag;
  // Keep TradingView's own coordinates intact. Removing these overrides gives
  // control back to its native drag handler, including on service shutdown.
  const releaseFavorites = () => {
    if (!favorites?.hasAttribute('data-tv-hud-favorites')) return;
    favorites.removeAttribute('data-tv-hud-favorites');
    for (const key of ['--tv-fav-left', '--tv-fav-top', '--tv-fav-width']) favorites.style.removeProperty(key);
  };
  const px = value => Math.round(value) + 'px';
  const positionOnBar = () => {
    const bounds = visibleRect(bar);
    if (!bounds?.height) {
      releaseFavorites();
      return false;
    }
    const dates = visibleRect(dateControl) || visibleRect(bar.querySelector('[data-name="date-ranges-menu"]'));
    const clock = visibleRect(bar.querySelector('[data-name="time-zone-menu"]'));
    const replay = visibleRect(document.querySelector('[data-name="replay-bottom-toolbar"]'));
    const right = Math.min(window.innerWidth, bounds.right, clock?.left ?? bounds.right) - 8;
    let cursor = dates ? dates.right + 19 : bounds.left + 361;
    let above = Math.min(bounds.top, replay?.top ?? bounds.top);
    // The time scale is directly above playback and must stay readable.
    for (const axis of document.querySelectorAll?.('.chart-markup-table.time-axis') || []) {
      const rect = visibleRect(axis);
      if (rect && Math.abs(rect.bottom - above) <= 4) above = rect.top;
    }
    let below = bounds.bottom;
    const obstacles = Array.from(document.querySelectorAll?.('.tv-floating-toolbar') || [])
      .filter(el => el !== favorites || !favoritesDocked).map(visibleRect).filter(Boolean);
    if (!docked) obstacles.push(pill.getBoundingClientRect());

    // Allocate the space between the dates and clock first. Stack overflow
    // rows away from the playback controls, in the same order as the bar.
    const place = ({ width, height }) => {
      let left = cursor;
      let top = bounds.top + (bounds.height - height) / 2;
      for (const box of obstacles) {
        if (box.top < top + height && box.bottom > top && box.left < left + width && box.right > left) {
          left = box.right + 8;
        }
      }
      if (left + width <= right && height <= bounds.height) {
        cursor = left + width + 16;
      } else {
        left = bounds.left + (bounds.width - width) / 2;
        if (above - height - 6 >= 8) {
          above -= height + 6;
          top = above;
        } else {
          below += 6;
          top = below;
          below += height;
        }
      }
      return {
        left: px(Math.max(8, Math.min(window.innerWidth - width - 8, left))),
        top: px(Math.max(8, Math.min(window.innerHeight - height - 8, top))),
      };
    };
    const pinPill = docked && !drag;
    if (pinPill) {
      Object.assign(root.style, place(pill.getBoundingClientRect()), { bottom: 'auto' });
      root.className = 'docked';
    }
    if (favorites && favoritesDocked && !favoritesDrag && visibleRect(favorites)) {
      const count = favorites.querySelectorAll?.('.tv-favorited-drawings-toolbar__widget').length || 0;
      const space = right - cursor - 24; // native grip
      const compact = count * 38 > space && count * 28 <= space;
      favorites.setAttribute('data-tv-hud-favorites', compact ? 'compact' : '');
      favorites.style.setProperty('--tv-fav-width', px(Math.max(64, Math.min(bounds.width, window.innerWidth) - 16)));
      const pos = place(favorites.getBoundingClientRect());
      favorites.style.setProperty('--tv-fav-left', pos.left);
      favorites.style.setProperty('--tv-fav-top', pos.top);
    }
    return pinPill;
  };
  const resizeObserver = window.ResizeObserver && new window.ResizeObserver(positionOnBar);
  const syncChartBar = () => {
    const next = chartBar();
    const control = next?.querySelector('[data-name="go-to-date"]');
    // The selected-drawing editor also uses .tv-floating-toolbar.
    const tools = document.querySelector?.('.tv-favorited-drawings-toolbar__widget')?.closest('.tv-floating-toolbar');
    if (next !== bar || control !== dateControl || tools !== favorites) {
      resizeObserver?.disconnect();
      if (tools !== favorites) {
        releaseFavorites();
        favorites = tools;
        favoritesDrag = null;
      }
      bar = next;
      dateControl = control;
      if (bar) {
        for (const el of [bar.parentElement, bar, dateControl?.parentElement, pill, favorites]) {
          if (el) resizeObserver?.observe(el);
        }
      }
    }
    if (!positionOnBar()) root.className = '';
  };
  const clampPosition = () => {
    if (positionOnBar()) return;
    if (!root.style.top && !root.style.left) return;
    const rect = root.getBoundingClientRect();
    const w = rect.width || 160;
    const h = rect.height || 40;
    const curLeft = parseFloat(root.style.left);
    const curTop = parseFloat(root.style.top);
    if (Number.isFinite(curLeft)) {
      root.style.left = Math.max(8, Math.min(Math.max(8, window.innerWidth - w - 8), curLeft)) + 'px';
    }
    if (Number.isFinite(curTop)) {
      root.style.top = Math.max(8, Math.min(Math.max(8, window.innerHeight - h - 8), curTop)) + 'px';
      root.style.bottom = 'auto';
    }
  };

  root.append(pill, toastEl);
  document.body.appendChild(root);
  clampPosition();

  const toast = (text, kind = 'ok') => {
    if (!text) return;
    toastEl.textContent = text;
    toastEl.className = kind === 'err' ? 'err' : 'ok';
    toastEl.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.style.display = 'none'; }, 4500);
  };

  const syncLock = () => {
    window.__tvOrderButtons?.setLiveLocked?.(liveLocked);
  };
  syncLock();

  lockBtn.addEventListener('click', e => {
    e.stopPropagation();
    liveLocked = !liveLocked;
    syncLock();
    refreshStatus();
    toast(liveLocked ? 'LIVE orders locked' : 'LIVE orders armed', liveLocked ? 'ok' : 'err');
  });

  // Own the grip gesture from pointer-down. Native dragging can swallow
  // mousemove, leaving the docking CSS in force for the whole drag.
  const onFavoritesStart = e => {
    if (e.button !== 0 || !favorites?.contains(e.target) || !e.target.closest?.('.tv-floating-toolbar__drag')) return;
    const r = favorites.getBoundingClientRect();
    favoritesDrag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: r.left, top: r.top };
    e.preventDefault();
    e.stopImmediatePropagation();
    favorites.setPointerCapture?.(e.pointerId);
  };
  const onFavoritesMove = e => {
    const d = favoritesDrag;
    if (!d || e.pointerId !== d.id) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 3) return;
    d.moved = true;
    releaseFavorites();
    const size = favorites.getBoundingClientRect();
    favorites.style.left = px(Math.max(0, Math.min(window.innerWidth - size.width, d.left + dx)));
    favorites.style.top = px(Math.max(0, Math.min(window.innerHeight - size.height, d.top + dy)));
    e.stopImmediatePropagation();
  };
  const onFavoritesEnd = e => {
    if (!favoritesDrag || e.pointerId !== favoritesDrag.id) return;
    const moved = favoritesDrag.moved;
    favoritesDrag = null;
    if (!moved) return;
    const bounds = visibleRect(chartBar());
    favoritesDocked = !!bounds && e.clientX >= bounds.left && e.clientX <= bounds.right &&
      e.clientY >= bounds.top && e.clientY <= bounds.bottom;
    try { localStorage.setItem(STORAGE_FAVORITES, favoritesDocked ? 'docked' : 'floating'); } catch { /* ignore */ }
    syncChartBar();
  };
  window.addEventListener('pointerdown', onFavoritesStart, true);
  window.addEventListener('pointermove', onFavoritesMove, true);
  window.addEventListener('pointerup', onFavoritesEnd, true);
  window.addEventListener('pointercancel', onFavoritesEnd, true);

  // Drag pill to reposition
  const onDragStart = e => {
    if (e.button !== 0 || e.target.tagName === 'BUTTON' || e.target.tagName === 'INPUT') return;
    const r = root.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
  };
  const onDragMove = e => {
    if (!drag) return;
    drag.moved = true;
    root.className = '';
    const size = pill.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - size.width - 8, e.clientX - drag.dx));
    const top = Math.max(8, Math.min(window.innerHeight - size.height - 8, e.clientY - drag.dy));
    root.style.left = left + 'px';
    root.style.top = top + 'px';
    root.style.bottom = 'auto';
  };
  const onDragEnd = () => {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    if (!moved) return;
    const r = pill.getBoundingClientRect();
    const bounds = chartBar()?.getBoundingClientRect();
    const midY = r.top + r.height / 2;
    docked = !!bounds?.height && midY >= bounds.top && midY <= bounds.bottom && r.right > bounds.left && r.left < bounds.right;
    syncChartBar();
    try { localStorage.setItem(STORAGE_POS, JSON.stringify({ left: Math.round(r.left), top: Math.round(r.top), docked })); } catch { /* ignore */ }
  };
  pill.addEventListener('mousedown', onDragStart);
  window.addEventListener('mousemove', onDragMove, true);
  window.addEventListener('mouseup', onDragEnd, true);
  window.addEventListener('resize', clampPosition);

  const getReplayController = async () => {
    const api = window.TradingViewApi;
    if (!api) return null;
    if (api._replayApi) return { controller: api._replayApi, modern: false };
    if (cachedReplayCtrl) return { controller: cachedReplayCtrl, modern: true };
    if (typeof api._loadReplayController === 'function') {
      const loaded = await api._loadReplayController();
      if (loaded?.controller) {
        cachedReplayCtrl = loaded.controller;
        return { controller: cachedReplayCtrl, modern: true };
      }
    }
    return null;
  };

  const readReplayStateSync = isReplayBroker => {
    try {
      const api = window.TradingViewApi;
      if (!api) return { inReplay: false, dateYmd: null };
      let r = api._replayApi || cachedReplayCtrl;
      const modern = !api._replayApi;
      if (!r && isReplayBroker && !loadingReplayCtrl && typeof api._loadReplayController === 'function') {
        loadingReplayCtrl = true;
        getReplayController().catch(() => {}).finally(() => { loadingReplayCtrl = false; });
      }
      if (!r) return { inReplay: !!isReplayBroker, dateYmd: currentReplayDateYmd };
      const started = !!unwrap(r.isReplayStarted?.());
      const curSec = Number(unwrap(modern ? r.replayCurrentDate?.() : r.currentDate?.()));
      const dateYmd = started && Number.isFinite(curSec) && curSec > 0 ? formatPacificDate(curSec * 1000) : null;
      return { inReplay: !!isReplayBroker || started, dateYmd };
    } catch {
      return { inReplay: !!isReplayBroker, dateYmd: currentReplayDateYmd };
    }
  };

  const setReplayBusy = busy => {
    replayBusy = busy;
    prevMonthBtn.disabled = busy;
    prevDayBtn.disabled = busy;
    dateBtn.disabled = busy;
    nextDayBtn.disabled = busy;
    nextMonthBtn.disabled = busy;
  };

  const closeReplayPop = () => {
    activeReplayPop?.remove();
    activeReplayPop = null;
  };

  const jumpReplayTo630 = async ymd => {
    if (replayBusy) return { ok: false, error: 'Replay jump already in progress' };
    let targetMs;
    try {
      targetMs = pacificWallTimeMs(ymd, '06:30');
    } catch (err) {
      toast(err.message, 'err');
      return { ok: false, error: err.message };
    }
    setReplayBusy(true);
    try {
      const rp = await getReplayController();
      if (!rp?.controller) throw new Error('Replay controller unavailable');
      const { controller: r, modern } = rp;
      const chartWidget = window.TradingViewApi?._activeChartWidgetWV?.value?.()?._chartWidget;
      if (!chartWidget) throw new Error('Active chart unavailable');
      if (modern) {
        const avail = r.replayAvailability?.()?.get?.(chartWidget.model().id());
        if (avail && !avail.isAvailable) throw new Error('Replay unavailable for this symbol/timeframe');
      } else if (typeof r.isReplayAvailable === 'function' && !unwrap(r.isReplayAvailable())) {
        throw new Error('Replay unavailable for this symbol/timeframe');
      }

      if (unwrap(r.isAutoplayStarted?.())) {
        await r.toggleAutoplay?.();
        await sleep(120);
      }

      toast(`Jumping Replay to ${ymd} 06:30 PT…`, 'ok');
      if (modern) {
        await r.showReplayToolbar(false);
        await r.selectDate(chartWidget, targetMs);
      } else {
        await r.showReplayToolbar();
        await r.selectDate(targetMs);
      }

      let landed = null;
      for (let i = 0; i < 32; i++) {
        await sleep(250);
        const started = !!unwrap(r.isReplayStarted?.());
        const curSec = Number(unwrap(modern ? r.replayCurrentDate?.() : r.currentDate?.()));
        const series = chartWidget.model?.()?.mainSeries?.();
        const loading = !!series?.isLoading?.();
        const lastSec = Number(series?.bars?.()?.last?.()?.value?.[0]);
        if (started && Number.isFinite(curSec) && curSec > 0) {
          const curMs = curSec * 1000;
          landed = { curMs, lastMs: Number.isFinite(lastSec) ? lastSec * 1000 : null, loading };
          if (!loading && curMs < targetMs && curMs >= targetMs - 60_000) break;
        }
      }

      if (!landed) throw new Error(`Replay did not load ${ymd} 06:30 PT`);
      currentReplayDateYmd = formatPacificDate(landed.curMs);
      refreshStatus();
      if (landed.curMs < targetMs && landed.curMs >= targetMs - 60_000) {
        const lastInfo = landed.lastMs ? ` · last bar ${formatPacificClock(landed.lastMs)}` : '';
        toast(`REPLAY · ${ymd} · Ready for 06:30 PT${lastInfo}`, 'ok');
        return { ok: true, date: ymd, targetMs, currentMs: landed.curMs, lastBarMs: landed.lastMs };
      }
      const actualDate = formatPacificDate(landed.curMs);
      const actualClock = formatPacificClock(landed.curMs);
      toast(`REPLAY · Landed at ${actualDate} ${actualClock} PT (no 06:30 bar?)`, 'err');
      return { ok: false, date: ymd, targetMs, currentMs: landed.curMs, actual: `${actualDate} ${actualClock}` };
    } catch (err) {
      toast(`REPLAY · ${err.message}`, 'err');
      return { ok: false, error: err.message };
    } finally {
      setReplayBusy(false);
    }
  };

  const openReplayPicker = () => {
    if (activeReplayPop) {
      closeReplayPop();
      return;
    }
    closeMenu();
    const todayYmd = formatPacificDate(Date.now());
    const initialYmd = currentReplayDateYmd || todayYmd;
    let [viewYear, viewMonth] = initialYmd.split('-').map(Number); // viewMonth: 1..12

    const pop = document.createElement('div');
    pop.id = 'tv-order-hud-replay-pop';

    const hdr = document.createElement('div');
    hdr.className = 'tv-hud-menu-hdr';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = 'Jump Replay · 6:30 AM PT';
    const escHint = document.createElement('span');
    escHint.textContent = '⇧⌥D · ESC';
    escHint.style.fontWeight = '400';
    escHint.style.color = '#787b86';
    hdr.append(titleSpan, escHint);

    const nav = document.createElement('div');
    nav.className = 'tv-hud-cal-nav';
    const prevMoBtn = document.createElement('button');
    prevMoBtn.className = 'tv-hud-btn tv-hud-step-btn';
    prevMoBtn.textContent = '‹';
    prevMoBtn.title = 'Previous month';
    const nextMoBtn = document.createElement('button');
    nextMoBtn.className = 'tv-hud-btn tv-hud-step-btn';
    nextMoBtn.textContent = '›';
    nextMoBtn.title = 'Next month';

    const selectsWrap = document.createElement('div');
    selectsWrap.className = 'tv-hud-cal-selects';
    const monthSel = document.createElement('select');
    monthSel.className = 'tv-hud-cal-select';
    SHORT_MONTHS.forEach((name, idx) => {
      const opt = document.createElement('option');
      opt.value = String(idx + 1);
      opt.textContent = name;
      monthSel.appendChild(opt);
    });
    const yearSel = document.createElement('select');
    yearSel.className = 'tv-hud-cal-select';
    const curYear = Number(todayYmd.slice(0, 4));
    const minYear = Math.min(curYear - 5, viewYear - 2);
    const maxYear = Math.max(curYear + 1, viewYear + 1);
    for (let y = minYear; y <= maxYear; y++) {
      const opt = document.createElement('option');
      opt.value = String(y);
      opt.textContent = String(y);
      yearSel.appendChild(opt);
    }
    selectsWrap.append(monthSel, yearSel);
    nav.append(prevMoBtn, selectsWrap, nextMoBtn);

    const grid = document.createElement('div');
    grid.className = 'tv-hud-cal-grid';

    const pickDate = ymd => {
      closeReplayPop();
      void jumpReplayTo630(ymd);
    };

    const pad2 = n => String(n).padStart(2, '0');
    const renderMonth = () => {
      monthSel.value = String(viewMonth);
      yearSel.value = String(viewYear);
      grid.textContent = '';
      for (const dow of ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']) {
        const el = document.createElement('div');
        el.className = 'tv-hud-cal-dow';
        el.textContent = dow;
        grid.appendChild(el);
      }
      const firstDow = new Date(Date.UTC(viewYear, viewMonth - 1, 1)).getUTCDay();
      const daysInMonth = new Date(Date.UTC(viewYear, viewMonth, 0)).getUTCDate();
      const prevMonthDays = new Date(Date.UTC(viewYear, viewMonth - 1, 0)).getUTCDate();
      const prevYear = viewMonth === 1 ? viewYear - 1 : viewYear;
      const prevMo = viewMonth === 1 ? 12 : viewMonth - 1;
      const nextYear = viewMonth === 12 ? viewYear + 1 : viewYear;
      const nextMo = viewMonth === 12 ? 1 : viewMonth + 1;

      const totalCells = Math.ceil((firstDow + daysInMonth) / 7) * 7;
      for (let i = 0; i < totalCells; i++) {
        let y = viewYear;
        let m = viewMonth;
        let d;
        let isMuted = false;
        if (i < firstDow) {
          y = prevYear;
          m = prevMo;
          d = prevMonthDays - firstDow + i + 1;
          isMuted = true;
        } else if (i >= firstDow + daysInMonth) {
          y = nextYear;
          m = nextMo;
          d = i - (firstDow + daysInMonth) + 1;
          isMuted = true;
        } else {
          d = i - firstDow + 1;
        }
        const ymd = `${y}-${pad2(m)}-${pad2(d)}`;
        const dow = i % 7;
        const btn = document.createElement('button');
        const classes = ['tv-hud-cal-day'];
        if (isMuted) classes.push('muted');
        else if (dow === 0 || dow === 6) classes.push('wknd');
        if (ymd === todayYmd) classes.push('today');
        if (ymd === currentReplayDateYmd) classes.push('selected');
        btn.className = classes.join(' ');
        btn.textContent = String(d);
        btn.title = `${ymd} · 6:30 AM PT`;
        btn.addEventListener('click', e => {
          e.stopPropagation();
          pickDate(ymd);
        });
        grid.appendChild(btn);
      }
    };

    prevMoBtn.addEventListener('click', e => {
      e.stopPropagation();
      viewMonth--;
      if (viewMonth < 1) { viewMonth = 12; viewYear--; }
      renderMonth();
    });
    nextMoBtn.addEventListener('click', e => {
      e.stopPropagation();
      viewMonth++;
      if (viewMonth > 12) { viewMonth = 1; viewYear++; }
      renderMonth();
    });
    monthSel.addEventListener('change', e => {
      e.stopPropagation();
      viewMonth = Number(monthSel.value);
      renderMonth();
    });
    yearSel.addEventListener('change', e => {
      e.stopPropagation();
      viewYear = Number(yearSel.value);
      renderMonth();
    });

    const foot = document.createElement('div');
    foot.className = 'tv-hud-cal-foot';
    const hint = document.createElement('span');
    hint.className = 'tv-hud-cal-hint';
    hint.textContent = 'Stops right before 6:30';
    const actions = document.createElement('div');
    actions.className = 'tv-hud-cal-actions';
    const qToday = document.createElement('button');
    qToday.className = 'tv-hud-btn';
    qToday.textContent = 'Today';
    qToday.addEventListener('click', e => {
      e.stopPropagation();
      pickDate(todayYmd);
    });
    actions.append(qToday);
    foot.append(hint, actions);

    renderMonth();
    pop.append(hdr, nav, grid, foot);
    document.body.appendChild(pop);

    const pr = pill.getBoundingClientRect();
    const pw = pop.offsetWidth || 252;
    const ph = pop.offsetHeight || 268;
    const left = Math.max(8, Math.min(window.innerWidth - pw - 8, pr.left));
    const above = pr.top - ph - 8;
    const top = above >= 8 ? above : Math.min(window.innerHeight - ph - 8, pr.bottom + 8);
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
    activeReplayPop = pop;
  };

  prevMonthBtn.addEventListener('click', e => {
    e.stopPropagation();
    closeReplayPop();
    const target = shiftMonth(currentReplayDateYmd, -1);
    void jumpReplayTo630(target);
  });
  prevDayBtn.addEventListener('click', e => {
    e.stopPropagation();
    closeReplayPop();
    const target = shiftWeekday(currentReplayDateYmd, -1);
    void jumpReplayTo630(target);
  });
  dateBtn.addEventListener('click', e => {
    e.stopPropagation();
    openReplayPicker();
  });
  nextDayBtn.addEventListener('click', e => {
    e.stopPropagation();
    closeReplayPop();
    const target = shiftWeekday(currentReplayDateYmd, 1);
    void jumpReplayTo630(target);
  });
  nextMonthBtn.addEventListener('click', e => {
    e.stopPropagation();
    closeReplayPop();
    const target = shiftMonth(currentReplayDateYmd, 1);
    void jumpReplayTo630(target);
  });

  const readBrokerState = () => {
    try {
      const trading = window.TradingViewApi?._tradingService?.trading();
      const broker = trading?.activeBroker();
      const sym = trading?.linking?.()?.value?.()?.symbol || '';
      const shortSym = sym.includes(':') ? sym.split(':').pop() : sym;
      if (!broker?.isConnected?.()) return { connected: false, text: 'NO BROKER', color: '#787b86', isLive: false, isReplayBroker: false };
      const id = broker.metainfo().id;
      const title = broker.metainfo().title;
      const acctType = broker.currentAccountType();
      const isLive = acctType === 'live';
      const isReplayBroker = id === 'REPLAYBROKER';
      const tag = isReplayBroker ? 'REPLAY' : id === 'Paper' ? 'PAPER' : isLive ? `LIVE · ${title}` : `${title} DEMO`;
      const color = isReplayBroker ? '#2962ff' : isLive ? (liveLocked ? '#f59e0b' : '#f23645') : '#089981';
      return { connected: true, text: shortSym ? `${tag} · ${shortSym}` : tag, color, isLive, isReplayBroker };
    } catch {
      return { connected: false, text: 'LOADING', color: '#787b86', isLive: false, isReplayBroker: false };
    }
  };

  const refreshStatus = () => {
    const s = readBrokerState();
    dot.style.background = s.color;
    label.textContent = s.text;
    if (s.isLive) {
      lockBtn.style.display = 'inline-block';
      lockBtn.textContent = liveLocked ? 'Locked' : 'Armed';
      lockBtn.className = 'tv-hud-btn' + (liveLocked ? '' : ' danger');
    } else {
      lockBtn.style.display = 'none';
    }
    const rp = readReplayStateSync(s.isReplayBroker);
    if (rp.dateYmd) currentReplayDateYmd = rp.dateYmd;
    if (rp.inReplay) {
      replayGroup.style.display = 'inline-flex';
      dateBtn.textContent = formatShortDate(currentReplayDateYmd);
      dateBtn.title = currentReplayDateYmd
        ? `Replay ${currentReplayDateYmd} · Click or press ⇧⌥D to jump to 6:30 AM PT`
        : 'Switch Replay date to 6:30 AM Pacific (⇧⌥D)';
    } else {
      replayGroup.style.display = 'none';
    }
    // TradingView can replace the entire bar when switching layouts.
    syncChartBar();
  };
  refreshStatus();
  const statusInterval = setInterval(refreshStatus, 800);

  const closeMenu = () => {
    activeMenu?.remove();
    activeMenu = null;
  };

  const fmt = n => (Number.isFinite(n) ? Number(n.toFixed(6)).toString() : '—');

  const openCursorMenu = (clientX, clientY) => {
    closeMenu();
    const api = window.__tvOrderButtons;
    if (!api) return;
    api.setPointer?.(clientX, clientY);
    const defaultQty = sortedQtys[sortedQtys.length - 1];
    const previews = {};
    const previewsByQty = {};
    try {
      for (const [side, type] of [['buy', 'stop'], ['sell', 'stop'], ['buy', 'limit'], ['sell', 'limit']]) {
        const key = `${side}-${type}`;
        if (type === 'stop') {
          previewsByQty[key] = {};
          for (const qty of sortedQtys) {
            previewsByQty[key][qty] = api.capture(true, side, type, qty);
          }
          previews[key] = previewsByQty[key][defaultQty];
        } else {
          previews[key] = api.capture(true, side, type, defaultQty);
        }
      }
    } catch (err) {
      toast(err.message, 'err');
      return;
    }
    const formatMeta = c => {
      if (c.stopLoss === undefined) return `${fmt(c.price)}`;
      const tp = c.takeProfit !== undefined
        ? (c.takeProfitQty !== undefined ? ` · TP ${c.takeProfitQty} @ ${fmt(c.takeProfit)}` : ` · TP ${fmt(c.takeProfit)}`)
        : '';
      return `${fmt(c.price)} · SL ${fmt(c.stopLoss)}${tp}`;
    };
    const sample = previews['buy-stop'];
    const shortSym = (sample.chartSymbol || '').split(':').pop();
    const menu = document.createElement('div');
    menu.id = 'tv-order-hud-menu';

    const hdr = document.createElement('div');
    hdr.className = 'tv-hud-menu-hdr';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = sample.priceSource === 'candle'
      ? `${shortSym} · Candle`
      : `${shortSym} · @ ${fmt(sample.price)}`;
    const escHint = document.createElement('span');
    escHint.textContent = 'ESC to close';
    escHint.style.fontWeight = '400';
    escHint.style.color = '#787b86';
    hdr.append(titleSpan, escHint);
    menu.appendChild(hdr);

    const sections = [
      {
        title: sample.stopLoss !== undefined ? 'Stop · No new SL/TP when adding' : 'Stop',
        rows: [
          { key: 'buy-stop', side: 'buy', type: 'stop', prefix: 'Buy', label: 'Buy Stop', cls: 'buy' },
          { key: 'sell-stop', side: 'sell', type: 'stop', prefix: 'Sell', label: 'Sell Stop', cls: 'sell' },
        ],
      },
      {
        title: 'Limit',
        rows: [
          { key: 'buy-limit', side: 'buy', type: 'limit', prefix: 'Buy', label: 'Buy Limit', cls: 'buy' },
          { key: 'sell-limit', side: 'sell', type: 'limit', prefix: 'Sell', label: 'Sell Limit', cls: 'sell' },
        ],
      },
    ];

    for (const sec of sections) {
      const secEl = document.createElement('div');
      secEl.className = 'tv-hud-section';
      const secTitle = document.createElement('div');
      secTitle.className = 'tv-hud-section-title';
      secTitle.textContent = sec.title;
      secEl.appendChild(secTitle);

      for (const row of sec.rows) {
        const defaultCap = previews[row.key];
        const byQty = previewsByQty[row.key];
        const group = document.createElement('div');
        group.className = 'tv-hud-order-group';

        const meta = document.createElement('div');
        meta.className = 'tv-hud-order-meta';
        const left = document.createElement('span');
        left.textContent = row.label;
        const right = document.createElement('span');
        right.textContent = formatMeta(defaultCap);
        meta.append(left, right);

        const grid = document.createElement('div');
        grid.className = 'tv-hud-qty-grid';
        for (const qty of sortedQtys) {
          const qtyCap = byQty ? byQty[qty] : defaultCap;
          const btn = document.createElement('button');
          btn.className = `tv-hud-order-btn ${row.cls}`;
          btn.textContent = `${row.prefix} ${qty}`;
          if (qtyCap.stopLoss !== undefined) {
            btn.title = `${row.label} ${qty} · ${formatMeta(qtyCap)}`;
            btn.addEventListener('mouseenter', () => { right.textContent = formatMeta(qtyCap); });
            btn.addEventListener('mouseleave', () => { right.textContent = formatMeta(defaultCap); });
            btn.addEventListener('focus', () => { right.textContent = formatMeta(qtyCap); });
          }
          btn.addEventListener('click', ev => {
            ev.stopPropagation();
            closeMenu();
            api.submit({
              id: crypto.randomUUID(),
              side: row.side,
              type: row.type,
              quantity: qty,
              ...qtyCap,
              capturedAt: Date.now(),
              liveLocked,
            });
          });
          grid.appendChild(btn);
        }

        group.append(meta, grid);
        secEl.appendChild(group);
      }

      menu.appendChild(secEl);
    }

    document.body.appendChild(menu);
    const mw = menu.offsetWidth || 290;
    const mh = menu.offsetHeight || 260;
    const left = Math.max(8, Math.min(window.innerWidth - mw - 8, clientX + 10));
    const top = Math.max(8, Math.min(window.innerHeight - mh - 8, clientY + 10));
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
    activeMenu = menu;
  };

  const isMenuClick = e => e.isTrusted && e.button === 0 && e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.target?.closest?.('#tv-order-hud-root, #tv-order-hud-menu, #tv-order-hud-replay-pop');

  const onMenuPointerDown = e => {
    if (!isMenuClick(e)) return;
    if (document.activeElement?.matches('input,textarea,[contenteditable="true"]')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    closeReplayPop();
    openCursorMenu(e.clientX, e.clientY);
  };

  const swallowMenuClick = e => {
    if (!isMenuClick(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  const onDocClick = e => {
    if (activeMenu && !e.target?.closest?.('#tv-order-hud-menu')) closeMenu();
    if (activeReplayPop && !e.target?.closest?.('#tv-order-hud-replay-pop, #tv-order-hud-replay-date')) closeReplayPop();
  };

  const onKeyDown = e => {
    if (e.key === 'Escape') {
      if (activeMenu) { e.preventDefault(); closeMenu(); }
      if (activeReplayPop) { e.preventDefault(); closeReplayPop(); }
      return;
    }
    if (e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyD') {
      if (document.activeElement?.matches('input,textarea,[contenteditable="true"]')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      openReplayPicker();
    }
  };

  document.addEventListener('pointerdown', onMenuPointerDown, true);
  document.addEventListener('mousedown', swallowMenuClick, true);
  document.addEventListener('click', swallowMenuClick, true);
  document.addEventListener('mousedown', onDocClick, true);
  document.addEventListener('keydown', onKeyDown, true);

  window.__tvOrderHud = {
    ownerId,
    toast,
    setLiveLocked: locked => { liveLocked = !!locked; syncLock(); refreshStatus(); },
    setCaptureBusy,
    openReplayPicker,
    jumpReplayTo630,
    helpers: { pacificWallTimeMs, shiftWeekday, shiftMonth, formatPacificDate, formatShortDate },
    dispose() {
      clearInterval(statusInterval);
      resizeObserver?.disconnect();
      releaseFavorites();
      window.removeEventListener('pointerdown', onFavoritesStart, true);
      window.removeEventListener('pointermove', onFavoritesMove, true);
      window.removeEventListener('pointerup', onFavoritesEnd, true);
      window.removeEventListener('pointercancel', onFavoritesEnd, true);
      clearTimeout(toastTimer);
      closeMenu();
      closeReplayPop();
      pill.removeEventListener('mousedown', onDragStart);
      window.removeEventListener('mousemove', onDragMove, true);
      window.removeEventListener('mouseup', onDragEnd, true);
      window.removeEventListener('resize', clampPosition);
      document.removeEventListener('pointerdown', onMenuPointerDown, true);
      document.removeEventListener('mousedown', swallowMenuClick, true);
      document.removeEventListener('click', swallowMenuClick, true);
      document.removeEventListener('mousedown', onDocClick, true);
      document.removeEventListener('keydown', onKeyDown, true);
      root.remove();
      style.remove();
      if (window.__tvOrderHud?.ownerId === ownerId) delete window.__tvOrderHud;
    },
  };
  return { installed: true };
}
