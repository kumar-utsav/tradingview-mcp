# TradingView MCP Local Mac Execution (with Ubuntu Trading Backend)

All TradingView MCP services and capture workflows run locally on the Mac from
`/Users/utsav/Projects/tradingview-mcp`, talking directly to TradingView Desktop
over loopback CDP (`127.0.0.1:9222`) and to the Trading app & PostgreSQL
database on `ubuntu_server_ts` over Tailscale (`http://100.125.89.9:5555`).

Run workflow commands locally from `/Users/utsav/Projects/tradingview-mcp` with
the private `.env` loaded:

```sh
node --env-file=.env workflows/SCRIPT.mjs ARGUMENTS
```

Keep capture packs and screenshots under
`/Users/utsav/Projects/tradingview-mcp/captures/`. Both capture workflows
temporarily reveal drawings when TradingView has globally hidden them, then
restore the original visibility before release.

Always-on Mac LaunchAgents (auto-start at login and auto-restart on crash):
- `com.tradingview-mcp.order-buttons` — order shortcuts, on-chart HUD, and local backtest capture
- `com.utsav.tradingview-replay` — replay bridge connected to `http://100.125.89.9:5555`
- TradingView MCP server (`src/server.js`) — launched locally over stdio by the MCP client with `--env-file=.env`
