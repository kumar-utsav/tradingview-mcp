# TradingView MCP on Ubuntu

New capture commands and files live in `/home/seungja/Projects/tradingview-mcp`
on `ubuntu_server_ts`. The trading app lives beside it under
`/home/seungja/Projects/trading`. The checkout on the Mac is for reading the
skills and editing code.

From the Mac, run a workflow command through the Ubuntu launcher. It sets the
remote working directory, loads the private server environment and uses the
installed Node version. Use server paths for capture packs and their inputs.

```sh
ssh -T ubuntu_server_ts /home/seungja/.local/bin/tradingview-mcp-node workflows/SCRIPT.mjs ARGUMENTS
```

Keep pack files and screenshots on Ubuntu. Read the artifacts through SSH.
For local visual inspection, copy only the required image to a temporary
directory with `scp` and remove the preview when finished. Preserve sealed
historical packs. Resume a pre-migration pack from the Mac if its evidence
references absolute Mac paths.

Both capture workflows temporarily reveal drawings when TradingView has
globally hidden them, then restore the original visibility before release.

Codex starts the Ubuntu MCP over SSH. The Mac login agent
`com.utsav.tradingview-cdp-tunnel` forwards Ubuntu's loopback port 19222 to
TradingView Desktop on the Mac at loopback port 9222. The Ubuntu user service
`tradingview-replay.service` uses the same tunnel and registers with the
Trading app while a chart is reachable. Launch or restart TradingView Desktop
on the Mac. The Mac's order shortcuts also remain local.
