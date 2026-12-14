/* global window, document, localStorage, crypto */

// Self-contained function serialized into TradingView tabs over CDP.
// Renders a compact draggable status pill + Option+Click cursor order menu
// that delegates all order capture and submission to window.__tvOrderButtons.
export function installOrderHud(ownerId, quantities = [4, 3, 2, 1], options = {}) {
  if (!document.body) {
    document.addEventListener('DOMContentLoaded', () => installOrderHud(ownerId, quantities, options), { once: true });
    return;
  }
  window.__tvOrderHud?.dispose();
  document.getElementById('tv-order-hud-root')?.remove();
  document.getElementById('tv-order-hud-menu')?.remove();
  document.getElementById('tv-order-hud-style')?.remove();

  const STORAGE_POS = 'tv-order-hud-pos-v1';
  const STORAGE_QTY = 'tv-order-hud-qty-v1';
  const sortedQtys = [...quantities].sort((a, b) => a - b);
  let selectedQty = Number(localStorage.getItem(STORAGE_QTY));
  if (!sortedQtys.includes(selectedQty)) selectedQty = sortedQtys[0] || 1;
  let liveLocked = options.lockLive === true;
  let toastTimer = null;
  let activeMenu = null;

  const style = document.createElement('style');
  style.id = 'tv-order-hud-style';
  style.textContent = `
    #tv-order-hud-root {
      position: fixed; z-index: 999990; left: 68px; bottom: 52px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12px; color: #d1d4dc; user-select: none;
    }
    #tv-order-hud-pill {
      display: flex; align-items: center; gap: 6px; padding: 5px 9px;
      background: rgba(19, 23, 34, 0.92); border: 1px solid rgba(120, 123, 134, 0.35);
      border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,0.45);
      backdrop-filter: blur(8px); cursor: grab;
    }
    #tv-order-hud-pill:active { cursor: grabbing; }
    .tv-hud-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
    .tv-hud-label { font-weight: 600; letter-spacing: 0.2px; white-space: nowrap; }
    .tv-hud-btn {
      background: rgba(42, 46, 57, 0.95); color: #d1d4dc; border: 1px solid rgba(120,123,134,0.3);
      border-radius: 5px; padding: 2px 7px; font-size: 11px; font-weight: 600; cursor: pointer;
    }
    .tv-hud-btn:hover { background: #363a45; color: #fff; }
    .tv-hud-btn.active { background: #2962ff; border-color: #2962ff; color: #fff; }
    .tv-hud-btn.danger { background: rgba(242, 54, 69, 0.18); border-color: rgba(242, 54, 69, 0.5); color: #ff6b78; }
    .tv-hud-btn.danger:hover { background: #f23645; color: #fff; }
    #tv-order-hud-toast {
      display: none; margin-top: 6px; padding: 5px 9px; max-width: 340px;
      background: rgba(19, 23, 34, 0.95); border: 1px solid rgba(120, 123, 134, 0.4);
      border-radius: 6px; font-size: 11px; line-height: 1.35; color: #e0e3eb;
      box-shadow: 0 4px 14px rgba(0,0,0,0.45);
    }
    #tv-order-hud-toast.ok { border-color: rgba(8, 153, 129, 0.7); }
    #tv-order-hud-toast.err { border-color: rgba(242, 54, 69, 0.8); color: #ff8a93; }
    #tv-order-hud-menu {
      position: fixed; z-index: 999999; min-width: 230px; padding: 8px;
      background: rgba(19, 23, 34, 0.97); border: 1px solid rgba(120, 123, 134, 0.45);
      border-radius: 9px; box-shadow: 0 10px 30px rgba(0,0,0,0.6);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12px; color: #d1d4dc; user-select: none;
    }
    .tv-hud-menu-hdr {
      display: flex; justify-content: space-between; align-items: center; gap: 8px;
      padding-bottom: 6px; margin-bottom: 6px; border-bottom: 1px solid rgba(120,123,134,0.25);
      font-size: 11px; color: #9598a1;
    }
    .tv-hud-menu-grid { display: grid; grid-template-columns: 1fr; gap: 5px; }
    .tv-hud-order-btn {
      display: flex; justify-content: space-between; align-items: center; gap: 10px;
      width: 100%; padding: 6px 9px; border-radius: 6px; border: 1px solid transparent;
      font-size: 12px; font-weight: 600; cursor: pointer; text-align: left;
    }
    .tv-hud-order-btn.buy { background: rgba(8, 153, 129, 0.18); border-color: rgba(8, 153, 129, 0.5); color: #26d0b1; }
    .tv-hud-order-btn.buy:hover { background: #089981; color: #fff; }
    .tv-hud-order-btn.sell { background: rgba(242, 54, 69, 0.18); border-color: rgba(242, 54, 69, 0.5); color: #ff6b78; }
    .tv-hud-order-btn.sell:hover { background: #f23645; color: #fff; }
    .tv-hud-order-sub { font-size: 10.5px; font-weight: 500; opacity: 0.9; font-variant-numeric: tabular-nums; }
  `;
  document.head.appendChild(style);

  const root = document.createElement('div');
  root.id = 'tv-order-hud-root';
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_POS) || 'null');
    if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
      root.style.left = Math.max(8, Math.min(window.innerWidth - 160, saved.left)) + 'px';
      root.style.top = Math.max(8, Math.min(window.innerHeight - 48, saved.top)) + 'px';
      root.style.bottom = 'auto';
    }
  } catch { /* ignore */ }

  const pill = document.createElement('div');
  pill.id = 'tv-order-hud-pill';
  pill.title = 'Drag to move · ⇧⌥+Click or ⌥+Space on any candle/price to place an order';
  const dot = document.createElement('span');
  dot.className = 'tv-hud-dot';
  const label = document.createElement('span');
  label.className = 'tv-hud-label';
  const lockBtn = document.createElement('button');
  lockBtn.className = 'tv-hud-btn';
  lockBtn.style.display = 'none';
  lockBtn.title = 'Toggle Live order lock';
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
  pill.append(dot, label, lockBtn, cancelBtn);

  const toastEl = document.createElement('div');
  toastEl.id = 'tv-order-hud-toast';

  root.append(pill, toastEl);
  document.body.appendChild(root);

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

  // Drag pill to reposition
  let drag = null;
  const onDragStart = e => {
    if (e.target.tagName === 'BUTTON') return;
    const r = root.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
  };
  const onDragMove = e => {
    if (!drag) return;
    const left = Math.max(8, Math.min(window.innerWidth - 140, e.clientX - drag.dx));
    const top = Math.max(8, Math.min(window.innerHeight - 40, e.clientY - drag.dy));
    root.style.left = left + 'px';
    root.style.top = top + 'px';
    root.style.bottom = 'auto';
  };
  const onDragEnd = () => {
    if (!drag) return;
    drag = null;
    const r = root.getBoundingClientRect();
    try { localStorage.setItem(STORAGE_POS, JSON.stringify({ left: Math.round(r.left), top: Math.round(r.top) })); } catch { /* ignore */ }
  };
  pill.addEventListener('mousedown', onDragStart);
  window.addEventListener('mousemove', onDragMove, true);
  window.addEventListener('mouseup', onDragEnd, true);

  const readBrokerState = () => {
    try {
      const trading = window.TradingViewApi?._tradingService?.trading();
      const broker = trading?.activeBroker();
      const sym = trading?.linking?.()?.value?.()?.symbol || '';
      const shortSym = sym.includes(':') ? sym.split(':').pop() : sym;
      if (!broker?.isConnected?.()) return { connected: false, text: 'NO BROKER', color: '#787b86', isLive: false };
      const id = broker.metainfo().id;
      const title = broker.metainfo().title;
      const acctType = broker.currentAccountType();
      const isLive = acctType === 'live';
      const tag = id === 'REPLAYBROKER' ? 'REPLAY' : id === 'Paper' ? 'PAPER' : isLive ? `LIVE · ${title}` : `${title} DEMO`;
      const color = id === 'REPLAYBROKER' ? '#2962ff' : isLive ? (liveLocked ? '#f59e0b' : '#f23645') : '#089981';
      return { connected: true, text: shortSym ? `${tag} · ${shortSym}` : tag, color, isLive };
    } catch {
      return { connected: false, text: 'LOADING', color: '#787b86', isLive: false };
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
    const previews = {};
    try {
      for (const [side, type] of [['buy', 'stop'], ['buy', 'limit'], ['sell', 'limit'], ['sell', 'stop']]) {
        previews[`${side}-${type}`] = api.capture(true, side, type);
      }
    } catch (err) {
      toast(err.message, 'err');
      return;
    }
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
    const menuQtyWrap = document.createElement('div');
    menuQtyWrap.style.display = 'flex';
    menuQtyWrap.style.gap = '3px';
    const menuQtyBtns = sortedQtys.map(q => {
      const b = document.createElement('button');
      b.className = 'tv-hud-btn' + (q === selectedQty ? ' active' : '');
      b.textContent = String(q);
      b.addEventListener('click', ev => {
        ev.stopPropagation();
        selectedQty = q;
        try { localStorage.setItem(STORAGE_QTY, String(q)); } catch { /* ignore */ }
        menuQtyBtns.forEach(btn => btn.classList.toggle('active', Number(btn.textContent) === selectedQty));
      });
      menuQtyWrap.appendChild(b);
      return b;
    });
    hdr.append(titleSpan, menuQtyWrap);

    const grid = document.createElement('div');
    grid.className = 'tv-hud-menu-grid';
    const items = [
      { key: 'buy-stop', side: 'buy', type: 'stop', title: 'Buy Stop', cls: 'buy' },
      { key: 'buy-limit', side: 'buy', type: 'limit', title: 'Buy Limit', cls: 'buy' },
      { key: 'sell-limit', side: 'sell', type: 'limit', title: 'Sell Limit', cls: 'sell' },
      { key: 'sell-stop', side: 'sell', type: 'stop', title: 'Sell Stop', cls: 'sell' },
    ];
    for (const item of items) {
      const cap = previews[item.key];
      const btn = document.createElement('button');
      btn.className = `tv-hud-order-btn ${item.cls}`;
      const left = document.createElement('span');
      left.textContent = item.title;
      const right = document.createElement('span');
      right.className = 'tv-hud-order-sub';
      right.textContent = cap.stopLoss !== undefined
        ? `${fmt(cap.price)} · SL ${fmt(cap.stopLoss)}`
        : `${fmt(cap.price)}`;
      btn.append(left, right);
      btn.addEventListener('click', ev => {
        ev.stopPropagation();
        closeMenu();
        api.submit({
          id: crypto.randomUUID(),
          side: item.side,
          type: item.type,
          quantity: selectedQty,
          ...cap,
          capturedAt: Date.now(),
          liveLocked,
        });
      });
      grid.appendChild(btn);
    }

    menu.append(hdr, grid);
    document.body.appendChild(menu);
    const mw = menu.offsetWidth || 240;
    const mh = menu.offsetHeight || 190;
    const left = Math.max(8, Math.min(window.innerWidth - mw - 8, clientX + 10));
    const top = Math.max(8, Math.min(window.innerHeight - mh - 8, clientY + 10));
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
    activeMenu = menu;
  };

  const isMenuClick = e => e.isTrusted && e.button === 0 && e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.target?.closest?.('#tv-order-hud-root, #tv-order-hud-menu');

  const onMenuPointerDown = e => {
    if (!isMenuClick(e)) return;
    if (document.activeElement?.matches('input,textarea,[contenteditable="true"]')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    openCursorMenu(e.clientX, e.clientY);
  };

  const swallowMenuClick = e => {
    if (!isMenuClick(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  const onDocClick = e => {
    if (activeMenu && !e.target?.closest?.('#tv-order-hud-menu')) closeMenu();
  };

  const onKeyDown = e => {
    if (e.key === 'Escape' && activeMenu) { e.preventDefault(); closeMenu(); return; }
    if (!e.isTrusted || e.code !== 'Space' || !e.altKey || e.shiftKey || e.ctrlKey || e.metaKey) return;
    if (document.activeElement?.matches('input,textarea,[contenteditable="true"]')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    const pt = window.__tvOrderButtons?.getPointer?.();
    if (!pt) { toast('Move cursor over a chart candle or price first', 'err'); return; }
    openCursorMenu(pt.x, pt.y);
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
    dispose() {
      clearInterval(statusInterval);
      clearTimeout(toastTimer);
      closeMenu();
      pill.removeEventListener('mousedown', onDragStart);
      window.removeEventListener('mousemove', onDragMove, true);
      window.removeEventListener('mouseup', onDragEnd, true);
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
