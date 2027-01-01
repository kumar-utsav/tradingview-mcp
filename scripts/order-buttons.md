# TradingView order shortcuts

Start one local service for the broker/account connected to the active
TradingView Desktop chart. Supported destinations: Paper Trading, Replay Broker,
Webull, and TradeStation. Demo accounts simulate; live accounts submit real
orders immediately when a shortcut is pressed, without a confirmation ticket.
Real Webull/TradeStation order acceptance and execution remain unverified.

## Start

1. If TradingView is closed, the launcher opens it with local CDP enabled (port
   9222). If it is already running without CDP, quit it with Cmd+Q when safe and
   run the launcher again. Never use the old debug shell script to repair a live
   session: it force-closes TradingView.
2. Connect the intended broker and account on the intended chart tab. For Replay,
   start the desired replay session first.
3. Double-click [Start TradingView Order Buttons.command](<Start TradingView Order Buttons.command>).
   If asked, bring the intended TradingView chart to the front; the launcher
   waits up to 30 seconds when Terminal has hidden the app. It never guesses a
   hidden destination. It prints the broker, account type, contract, and readiness.
   After readiness, the service runs independently of Terminal; closing the
   launcher window no longer stops the shortcuts.
4. Focus that chart, move the vertical crosshair over the desired candle (or into
   empty chart space to select a price), and press a shortcut.

The launcher finds Node.js on PATH or under `~/.nvm/versions/node/`; set
`TV_ORDER_NODE` to override the executable. No login/reboot autostart is installed.
Stop the background service with `node scripts/order-buttons.mjs stop`.
`serve` remains the foreground/debug option and stops with Control+C.
Starting another service automatically stops
the previous one, waits for outstanding acknowledgements, and replaces its handlers.
It does not cancel or modify existing broker orders.

The service pins the tab, broker, account, account type, and the chart IDs and
resolved contracts present in its layout at startup. In split layouts it uses the
chart under the mouse and that chart’s price scale, even if a different chart was
last clicked. Restart after adding charts or changing a chart’s symbol.
Restart the same launcher after changing those or the replay session. If the
original tab is closed, it never attaches to a different tab automatically.
It restores lost key handlers and reconnects to the original tab when available.
The retained [Replay launcher](<Start Replay Order Buttons.command>) is a
Replay-only compatibility path still used by the existing Stream Deck button.
New Stream Deck launcher buttons should use the standard launcher.

## Stream Deck shortcuts

Use **System → Hotkey** for each order button. Control means ⌃, not Command ⌘.
Use **System → Open** with the standard `.command` file for one start-service button.

| Order | 4 contracts | 3 contracts | 2 contracts | 1 contract |
|---|---|---|---|---|
| Buy Limit | F13 | Shift+F13 | Control+F13 | Control+Shift+F13 |
| Buy Stop | F17 | Shift+F17 | Control+F17 | Control+Shift+F17 |
| Sell Limit | F18 | Shift+F18 | Control+F18 | Control+Shift+F18 |
| Sell Stop | F16 | Shift+F16 | Control+F16 | Control+Shift+F16 |

**Cancel all pending orders: F19** (no modifiers). This needs TradingView focus
but does not require the pointer over the chart. It targets the entire pinned
account, across all symbols, including protective stop-loss/take-profit orders.
Positions remain open. Orders can fill before cancellation reaches the broker.
It uses the same serialized queue and account/session checks; partial or unknown
outcomes block further requests until inspected. Preview modes only report a count.

F14/F15 remain aliases for Buy Stop/Sell Limit. They did not reach TradingView
from this Mac's Stream Deck during diagnosis. F17/F18 passed CDP keyboard tests;
physical device delivery is a separate check. The handlers operate only in the
connected TradingView chart; Stream Deck hotkey actions themselves are not restricted
to TradingView unless its profile is configured that way.

## Order behavior

- When the vertical crosshair highlights a loaded candle, Buy Limit and Sell
  Stop use its low minus two ticks; Buy Stop and Sell Limit use its high plus
  two ticks. The pointer can be above or below the candle body/wick. The hovered
  chart supplies both candle data and instrument tick size, including split panes.
- In empty chart space, pointer Y supplies the price, rounded to the instrument
  tick size. Moving off a candle never reuses that candle's captured price.
  Adjusted candle extremes are aligned outward to a valid tick before applying
  the two-tick buffer. Explicit CLI `--price` continues to use the supplied price.
- Buy Limit/Sell Stop must be below the market; Sell Limit/Buy Stop above it.
  Marketable/already-triggered prices are rejected. Pending orders can fill later.
- Candle-based Buy Stop and Sell Stop entries normally include a native
  stop-loss bracket (no native take-profit) plus a separate opposite-side
  partial take-profit **Limit** order at 2R for **50% rounded up**
  (`Math.ceil(quantity / 2)`: 4→2, 3→2, 2→1, 1→1). Buy Stop enters at
  high + 2 ticks with a candidate SL at low − 2 ticks (and a separate Sell Limit
  at 2R); Sell Stop enters at low − 2 ticks with a candidate SL at high + 2 ticks
  (and a separate Buy Limit at 2R). If the dollar loss on that two-tick candle
  stop is less than $200 for the order's contract size and instrument point
  value, the SL widens to $200 (rounded up to the next valid tick when $200 is
  not an exact tick multiple); otherwise the two-tick candle SL is used. The 2R
  limit price is placed at twice the actual stop-loss distance from entry.
- Because the partial take-profit is a separate unlinked Limit order (allowing
  partial exits), `F19` cancels both pending orders; if you cancel the entry or
  get stopped out manually, cancel any remaining working partial Limit order.
- **Adding to a position places no new stop-loss or partial take-profit.** This
  applies to a Buy Stop while long or a Sell Stop while short on the same
  account and resolved contract. The shortcut leaves existing stops, targets,
  and their quantities alone. Check the quantity covered after adding. A pending
  add stays standalone even if you close the position before it fills.
- The shortcut checks filled positions at submission. Pending entries alone
  do not count. Flat and opposite-side orders keep the usual entry+SL and
  partial 2R limit. If the position cannot be determined or the decision changes
  during preparation, the shortcut rejects the request. Limits and empty-space
  orders remain standalone.
- For initial candle stop entries the broker must advertise native order-bracket
  and stop-loss support. Both the entry+SL and the partial Limit order are
  prepared before submission. The partial Limit is submitted only after the
  entry and its SL are verified in read-back. If an entry is acknowledged but
  its SL or partial Limit read-back cannot be verified, the queue blocks for
  manual inspection; it never retries automatically.
- Each press creates a separate DAY entry, without ticket reuse, modification,
  or cancellation. Existing orders and positions are preserved
  by entry shortcuts; F19 is the explicit account-wide cancellation action.
- Requests are serialized with a maximum queue of 64; held-key repeats are ignored.
  Captured requests expire after five seconds. An uncertain submission outcome
  blocks further requests: inspect broker orders before restarting, never blindly retry.
- Replay uses historical broker quotes and its own order store. It does not advance
  bars or autoplay. A changed session or rewind rejects queued requests.
- The helper also repairs blank-symbol Replay reports for startup-pinned chart
  hosts. TradingView's normal order feed uses this mapping, keeping entry and
  stop-loss drag edits in sync with the broker. The adapter changes only missing
  symbol metadata, preserves native prices/IDs/quantities, and restores the
  original feed when the helper stops. Unknown hosts or changed symbols are
  never guessed.
- No custom chart banners are shown. Details and errors appear in the terminal.

## Always-on mode & On-chart HUD (`--auto`)

To keep order shortcuts running continuously across TradingView restarts, tab switches, layout changes, and symbol changes — and to place orders without a Stream Deck:

```sh
# Install macOS LaunchAgent (auto-starts at login and stays running)
node scripts/order-buttons.mjs install-daemon

# Check status (lists attached chart tabs)
node scripts/order-buttons.mjs status

# Uninstall LaunchAgent
node scripts/order-buttons.mjs uninstall-daemon
```

In `--auto` mode:
- **Stream Deck shortcuts (`F13`/`F16`/`F17`/`F18`/`F19`) work unchanged** on every open TradingView chart tab.
- **No-Stream-Deck on-chart HUD**: a compact draggable status pill shows the active broker/account (`REPLAY`, `PAPER`, or `LIVE` with a one-click **Locked/Armed** toggle) and a one-click **`Cancel All`** button.
- The pill docks beside the date ranges on the bottom chart bar and follows it
  when you resize the lower panel. If the space beside the dates is too narrow,
  it moves above the controls and returns when there is room again.
  Drag the label away to float it, or drop it
  back on the bar to dock again. The choice persists across restarts.
- TradingView’s visible **Favorite Drawing Tools** dock beside the pill. On
  smaller windows they move above the playback controls and wrap into rows.
  Drag the dotted handle away to float the favorites independently, or drop
  it onto the bottom chart bar to pin them again. The helper remembers this
  choice and leaves the selected drawing’s editing toolbar alone.
- **Replay 6:30 AM Pacific switcher (`⇧⌥D`)**: when in Replay mode, the HUD pill adds compact `‹` / date / `›` controls to jump directly to any date right before **6:30 AM Pacific** (next bar step reveals the 6:30 AM candle, skipping weekends on `‹`/`›` and requiring a second click if the current replay session has trades). Press `⇧⌥D` from any chart to open the date picker.
- **Cursor order menu (`⇧⌥+Click`)**: Shift+Option+Click on any candle or empty price level to open a quick order menu right at the cursor with live per-quantity entry, stop-loss, and 2R take-profit previews for `Buy Stop`, `Buy Limit`, `Sell Limit`, and `Sell Stop`.
- Pass `--no-hud` to disable the on-chart HUD or `--lock-live` to start with live accounts locked until unlocked in the pill.
- All legacy single-tab pinned modes (`--connected`, `--paper`, `--replay`, `--live-*`, `--demo-*`, `--dry-run-*`) remain supported.

## CLI

```sh
node scripts/order-buttons.mjs install-daemon
node scripts/order-buttons.mjs uninstall-daemon
node scripts/order-buttons.mjs serve --auto
node scripts/order-buttons.mjs start --auto
node scripts/order-buttons.mjs serve --connected
node scripts/order-buttons.mjs start --connected
node scripts/order-buttons.mjs status
node scripts/order-buttons.mjs stop
node scripts/order-buttons.mjs serve --connected --sizes 10,7,3,1
```

Multiple visible matching charts require the intended tab to have focus or
`--target TARGET_ID`. Broker/instrument limits still apply to quantities.
For explicit-price local triggers, `order buy|sell limit|stop QUANTITY --price PRICE`
submits through the running service. Omitting `--price` captures the pointer and
requires TradingView focus. This is an execution command, not a validation command.

Optional dedicated CLI modes remain for diagnostics: `--paper`, `--replay`,
`--dry-run-webull`, `--dry-run-tradestation`, `--demo-tradestation`, and
`--live-webull`/`--live-tradestation` (the last two require `--enable-live-orders`).
Dry-run modes never submit. These are optional modes of the same service.

## Verification

```sh
npm run test:order-buttons
npm run lint
node scripts/check-order-buttons-broker.mjs --paper
node scripts/check-order-buttons-broker.mjs
node scripts/check-order-buttons-broker.mjs --tradestation
```

Broker preflight checks all 16 combinations on every registered chart without submission or replacing the
running service. It requires the selected broker to be connected outside Replay.
It does not establish quote freshness, data entitlements, buying power, or live
broker acceptance. Adapter maximum quantity may be a placeholder.

The reusable simulator integration check is **opt-in** and creates simulated orders:

```sh
node scripts/check-order-buttons-simulator.mjs --paper-simulation
node scripts/check-order-buttons-simulator.mjs --replay-simulation
```

Run only on the matching Paper/Replay account with that service running (standard
connected mode is accepted). Pause Replay first. The check exercises keyboard
aliases, handler recovery and queued requests; preserves prior orders/positions
and replay time; and cancels only test-created IDs. Generated reports go into a
unique operating-system temporary directory, never into the checkout. Unit tests
use fixtures and do not connect to TradingView or submit real orders.

Explicit broker rejections (including buying power, price, quantity, permissions,
market hours, or risk restrictions) are reported without blocking subsequent
requests when the account and order connection remain verifiable. Sizes are never reduced automatically and orders are never
retried automatically. Missing acknowledgements and transport failures continue
to block the queue until the broker order state is checked.
