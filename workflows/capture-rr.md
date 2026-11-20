# Capture risk and reward — current policy

This is the shared policy for new backtest and journal captures, including adds,
scale-outs, Details fields and explicit amendments. It supersedes older fixed-stop,
last-exit-only and MFE-as-execution-RR instructions. Older sealed packs retain their
original evidence until the user explicitly requests an amendment.

## 1. Entry identity and stop

Reconcile actual fills FIFO into flat-to-flat positions. Each opening fill,
including each add, has its own immutable entry identity, actual fill price,
quantity and allocated closing fills. Keep the shared position identity and
chronological entry order. A new position after flat starts a new group.

For each entry independently, identify its chart entry candle at the captured
timeframe and the candle immediately before it. Preserve the approved chart-entry
anchor: futures use the actual opening fill price/candle; option tools use the
underlying chart anchor recorded by the journal workflow.

- Short SL = prior candle HIGH + 2 × verified chart instrument tick size.
- Long SL = prior candle LOW − 2 × verified chart instrument tick size.
- Risk distance = absolute difference between that entry's price and its SL.

Use two ticks, not two points. The buffer applies only to the SL. Keep this entry's
risk distance for its Initial RR, Final RR and every allocated exit RR; each add
has its own prior candle, SL and denominator. Moving an actual order later does
not silently change these capture metrics. Missing prior-candle/tick evidence,
nonpositive risk or an SL on the favorable side prevents completion of that metric.

This replaces fixed 20-tick futures stops, fixed $0.50 underlying stops and using
a losing final fill as the display stop. Preserve imported orders, fills, fees,
P/L and outcomes. This capture rule does not prove a historical order was placed
at the derived SL.

## 2. Initial RR, Final RR and each exit's RR

For a long, signed move = exit price − entry price. For a short, signed move =
entry price − exit price. Execution-based RR = signed move / that entry's risk
distance. Keep positive, zero and negative values. Retain calculation precision
(up to eight decimal places); Details may format to two decimals without changing
the stored values. RR is not multiplied by quantity or adjusted for fees.

| Details value | Eligible exits | Calculation |
|---|---|---|
| Initial RR | Only the entry's own FIFO-allocated actual closing fills | Best favorable eligible exit's signed move / own risk distance |
| Final RR | The entry's own exits plus exits allocated to its subsequent adds in the same position | Best favorable eligible exit's signed move / this entry's own risk distance |
| Exit / profit-taking RR | One actual FIFO-allocated closing fill or lot | That exit's signed move / its matched opening entry's risk distance |

“Best” means the highest actual closing-fill price for a long, lowest for a short.
If all eligible exits are adverse, keep the least adverse actual exit and its
negative RR. Use neither the last chronological exit nor a candle high/low or MFE
as an execution endpoint. Do not sum or average Initial/Final RR across entries.

With an initial entry and four adds there are five entries. Entry 1's Final RR
considers exits from entries 1–5; entry 2 considers 2–5; entry 3 considers 3–5;
entry 4 considers 4–5; entry 5 considers only its own exits. Each entry retains its
own price and denominator. Earlier entries' exits never enter a later add's RR.
The best eligible actual exit price/time must be retained for each metric.

For each scale-out, Details must show entry identity, exit time, side, price,
FIFO-allocated quantity and signed RR, in chronological order. Include final
closing fills and losing/breakeven closes as exit rows; a close alone does not
prove the user's intention was profit-taking. Preserve distinct actual fills even
at the same time, candle or price. If one exit order closes multiple opening lots,
show one allocation per matched entry, each with that entry's denominator. Their
quantities must sum to the original exit fill quantity; never duplicate it.
Keep actual fees and P/L allocated once. These exit rows do not create new trade
records, alter trade counts or duplicate the position's P/L.

## 3. Journal chart basis and native tool evidence

For futures replay and futures journal, use actual execution entry/exit prices
and verified tick size. Source the best-exit metrics as
`best_execution_exit_over_display_stop`; identify individual exit metrics as
execution-fill calculations using the same captured retest stop.

Option premiums and underlying chart prices are different instruments. Preserve
option fills as imported financial facts and callout text. For chart-based RR,
retain the approved underlying entry anchor and retest stop. Freeze the underlying
candle for each actual eligible closing fill; use that candle's close for its
chart-based exit RR and choose the most favorable of those actual execution-candle
closes for chart-based Initial/Final RR. Record source
`underlying_best_execution_exit_candle_close_over_display_stop` for best-exit
metrics and an explicit underlying-exit-candle-close source for each exit row.
Label this chart-based RR; it is not option-premium RR or an underlying fill.
Missing candle evidence remains unavailable with a reason; never mix price bases
or substitute a candle extreme.

Retain exact native TradingView position-tool label evidence separately:
drawing ID, label, compact flag, numeric value and source. Reread after tool
geometry changes, before chart release. The existing legacy Details `rr` field
retains the exact captured native number. Use `rr_metrics.initial_rr` and
`rr_metrics.final_rr` for the entry metrics above; native label evidence can
support Initial RR only when its entry, retest stop and best own-exit target match.
Where rounding, an MFE display target, loss rendering or a single whole-trade tool
differs, retain the native value and identify the entry calculation's source;
never relabel a calculated value as a native label read.

Journal retains one chart per imported trade showing every fill, and its existing
trade-level notes handoff. Derive per-entry and per-exit RR within that trade's
Details; this policy does not request extra entry screenshots/notes, split broker
rows or duplicate imported financial totals. Backtest continues one reviewable
record/screenshot per opening fill/add, with shared position identity.

## 4. Capture, save and verify

1. Before release, freeze fill IDs/times/prices/quantities, position/entry order,
   FIFO lots, entry anchor, timeframe, verified tick size, prior candle bounds/time,
   two-tick buffer, exact SL and risk distance. Retain all eligible exit evidence
   and required underlying candles. Preserve native RR label receipts and inspect
   all required screenshots. Restore/remove generated marks and verify release.
2. Seal an entry metric record and one exit-RR record per allocated closing lot.
   Each exit record must carry immutable opening/closing fill IDs or indices,
   position/entry identity, timestamp, side, actual exit price, allocated quantity,
   entry/SL/risk inputs, signed RR, price basis and source. For option charts also
   retain the underlying candle time/close. Keep contract-ticks, quantity-weighted
   captured ticks, modeled costs and P/L separate from these RR values.
3. After release use only the pack and APIs. Collect supplied notes, preserve raw
   dictation and existing tags/resources, and apply supported existing checklist
   items through the maintained checklist-only flow. Complete notes plus finish
   authorization still governs publication. A workflow edit does not authorize
   publishing a pending capture, historical backfills or live recapture.
4. Save Initial RR, Final RR, stop evidence and every exit RR through supported
   backend storage, preserving native receipts. Verify backend support before
   publishing; a legacy numeric `rr` field or a note mentioning exits is not
   structured per-exit RR storage. If support is missing, retain recovery and
   report the feature/capture as incomplete; do not claim a UI/save implementation
   exists merely because it is specified here.
5. Independently read back every mapped entry and exit: exact IDs, quantities,
   time/price/basis, SL/denominator, individual RR, Initial RR and Final RR. Recompute
   from sealed evidence, reconcile allocated exit quantities, and verify screenshots,
   notes, unchanged execution facts/fees/P&L and preserved checklist selections.
   Completion requires all requested metrics, not HTTP success or only the maximum
   RR. Delete completed packs only after the full required read-back succeeds.

### Implemented storage paths

Backtest seals `rr_metrics.exit_rr` with the replay pack and saves through
`PUT /backtest/:id/rr-metrics`; the server independently derives rows from saved
FIFO lots, then the publisher compares the full read-back. Readiness advertises
`exit_rr:true`. Extending a previously saved RR record requires unchanged core
stop/final-exit evidence; changed inputs still require a coordinated amendment.

New one-chart journal packs seal `trade-rr.json` with every entry's stop/candle
inputs and expected exit rows. `journal-notes.mjs` saves it through guarded
`PUT /journal/:id/rr-metrics` and verifies `GET` on the same route. This stores
metrics within existing journal entry data without extra screenshots, separate
entry notes or duplicate broker rows. Require `journal_trade_rr:true` and
`exit_rr:true`. Preserve the whole-trade native label receipt separately from
calculated entry values. Legacy per-entry screenshot packs retain their path.

## 5. Explicit amendments and legacy recovery

After release, preserve original sealed files/screenshots and native labels.
An explicitly requested correction adds an amendment with user authorization,
original frozen hash, unchanged source mapping, policy version, revised stop/exit
inputs and recomputed affected entry/exit metrics. Keep superseded amendments as
provenance and use guarded writes with a fresh baseline; never force over
concurrent edits. A stop change recalculates every affected exit RR as well as
Initial/Final RR. A best-exit change recalculates the affected entry and earlier
entries whose eligible subsequent adds include it.

Existing RR amendments use `rr-amendment.json`; retest corrections use
`stop-amendment.json`. Preserve original native RR separately and label corrected
Initial RR `calculated_stop_policy_amendment` where appropriate. Old screenshots
must not be claimed to show amended geometry or newly read labels. Missing frozen
evidence requires a separately coordinated capture window. Older sealed packs
resume under their sealed policy unless explicitly amended; do not automatically
rewrite them to the new metrics.
