# MES on 52-minute bars · Flux Charts retest tests

[Open the saved TradingView layout](https://www.tradingview.com/chart/1l8orbnR/) · [Video backtest at 11:00](https://www.youtube.com/watch?v=ow1YEpRllkQ&t=660s) · [Trades](trades.csv) · [Pine strategy](MES-52m.pine)

**The two setups compared in the video both lost money on this MES sample.** The inversion setup generated only one trade. The strongest result came from trading confirmed balanced price range (BPR) retests directly. That is an additional test based on the [third setup at 8:56](https://www.youtube.com/watch?v=ow1YEpRllkQ&t=536s). The presenter did not show a BPR backtest.

## Results in TradingView Strategy Tester

September 19 through December 18, 2026, inclusive, on CME_MINI:MES1! as traded. The first available bar began Sunday, September 20 at 3 pm Pacific. The 1,746 bars cover the full electronic session. Each row is a separate simulation with one MES contract and $100,000 starting capital. All positions closed. Figures are USD before fees, slippage and any cost of rolling contracts.

| Test | Wins / trades | Win rate | Profit or loss | Return | Profit factor | Max drawdown |
|---|---:|---:|---:|---:|---:|---:|
| Structure break → classic FVG | 6 / 25 | 24.0% | −$2,277.50 | −2.28% | 0.60 | $3,682.50 |
| Structure break → inversion FVG | 0 / 1 | 0.0% | −$387.50 | −0.39% | 0.00 | $387.50 |
| Structure break → BPR | 2 / 7 | 28.6% | −$5.00 | −0.005% | 1.00* | $1,065.00 |
| BPR direct | 7 / 19 | 36.8% | +$2,058.75 | +2.06% | 1.93 | $1,088.75 |

*The BPR result with a structure break rounds to 1.00. The ratio was 0.997 before costs. The tests overlap, so adding their P&L would double-count some trades.*

BPR direct recorded five targets, four stops and ten exits on opposite signals. Longs earned $938.75 over eight trades and shorts earned $1,120 over eleven trades. With only 19 trades, the result is preliminary. No trades were placed on a broker or replay account.

### What changes the conclusion

- **Contract rolls.** On December 14 at 3 pm Pacific, MES1! opened 57 points above the preceding close. Three runs held a short across that gap. A continuous chart can include price changes between contracts that a single futures position would not earn or lose. A second set of native TradingView runs used its back-adjusted series. Neither series explicitly simulates the two fills needed to roll a contract.
- **Swing length.** With three, five and ten bars on either side of a pivot, classic FVG lost $2,562.50, $2,277.50 and $1,656.25 respectively. BPR with a structure break earned $718.75, lost $5 and earned $1,095. Results depend on how a break is defined. [Parameter checks](sensitivity.csv) include next-bar fills and a stricter continuation rule.
- **Inversion sample.** The free indicator flagged seven flips, four had a qualifying fresh retest, and two also followed a matching break. The second signal arrived during the existing long. With pyramiding disabled this produced one completed trade. There is too little information to rank this setup.

| Back-adjusted MES1! | Trades | Wins | P&L | Max drawdown |
|---|---:|---:|---:|---:|
| Classic FVG | 24 | 7 | −$750.00 | $3,576.25 |
| Inversion FVG | 1 | 0 | −$390.00 | $390.00 |
| BPR with structure break | 7 | 3 | +$1,061.25 | $1,070.00 |
| BPR direct | 22 | 8 | +$2,562.50 | $1,096.25 |

## How the tests were built

The video uses the separate PAT Backtester, which did not appear in the available scripts. The saved private strategy **MES 52m • Flux retest comparison** reconstructs the rules in Pine. It calculates signals from price and volume using the public studies' logic. Changing an overlay's settings does not change strategy inputs. The exact PAT defaults, signal sequencing and fills cannot be verified. The video shows a different market, currency and test period.

1. For the [two video tests](https://www.youtube.com/watch?v=ow1YEpRllkQ&t=673s), a close through the latest confirmed swing high arms a long and a close through the swing low arms a short. The test uses five bars on each side, including the right side only after it has closed. A new break replaces the prior direction. The first later matching retest consumes the signal. A zone may predate the break. The optional continuation setting requires two successive breaks in the same direction.
2. The first touch of a fresh gap must close back outside on the expected side, consistent with [PAT retest definitions](https://www.fluxcharts.com/articles/pat-backtester-entry-conditions). A failed first touch spends the zone. An inversion requires a close through the original gap and a later retest from the other side. The free inversion script discards gaps broken in fewer than three bars. No discretionary premium, discount or candle-strength filter was added to the mechanical comparison.
3. BPR direct uses the study's retest flag and requires a bullish candle for a long or bearish for a short. The other BPR run also requires the same preceding break as tests 1 and 2. Both use the fixed exits for comparability. The earlier discretionary swing targets and zone stops were not used.
4. Entry is at the retest close. A 1% stop and 2% profit target are measured from entry price and rounded to 0.25 points. Opposite signals close and reverse the position. No session-end exit, trailing stop or pyramiding. The [exit settings at 11:48](https://www.youtube.com/watch?v=ow1YEpRllkQ&t=708s) and [PAT backtest defaults](https://www.fluxcharts.com/articles/pat-backtester-backtesting-parameters) informed the setup. [CME contract specifications](https://www.cmegroup.com/markets/equities/sp/micro-e-mini-sandp-500/specs) give $5 per point or $1.25 per tick.

### Saved indicators

- [Fair Value Gaps (Volumetric)](https://www.tradingview.com/script/W4oyz3qC-Fair-Value-Gaps-Volumetric-Flux-Charts/) uses Close, Volume Threshold 50%, All, Extreme. The [3:39 screen](https://www.youtube.com/watch?v=ow1YEpRllkQ&t=219s) shows 50%. In the script that means the five-bar volume average must exceed half the 15-bar average, a weaker condition than the spoken description of above-average volume.
- [Inversion Fair Value Gaps](https://www.tradingview.com/script/Uq3MUnBe-Inversion-Fair-Value-Gaps-Flux-Charts/) uses Close for both invalidations, Volume Threshold 50%, Same Type and Normal. Its 1,750-bar lookback starts four bars before the test. The Pine input pins that start for reproducibility.
- [Balanced Price Range](https://www.tradingview.com/script/XA98pxm4-Balanced-Price-Range-Flux-Charts/) uses the default All, Close for FVG, Wick for BPR, sensitivity 2 and retest labels enabled.

## Reproduce and inspect

Open the strategy settings on the saved layout and change **Inputs → Test** to FVG, IFVG, BPR with BOS or BPR direct. FVG is selected on the saved layout. The strategy filters entries using its own dates, so the Strategy Report header may show a longer chart history. Keep the chart on MES1! at 52 minutes with electronic hours and TRD selected to reproduce the main table. If testing a different date range, also adjust the IFVG history start. The built-in strategy properties allow commission and slippage.

The [native reports](strategy-tester.json) contain eight sets of TradingView metrics and fills. [Trades](trades.csv) uses Pacific bar-open timestamps with UTC offsets. Entries filled at the close of the indicated bar. Blank zone fields on BPR rows reflect the use of native retest signals. The 52 trade records across four as-traded runs matched on entry and exit bars, prices and P&L. All four maximum drawdowns matched. An independent calculation matched all BPR detection and retest flags over the test window and all seven IFVG creation flags. The classic FVG study only emits its creation alert on the last bar, so its historical entries were reconstructed from its published detection logic.

Run these commands in this directory with Python 3.9 or newer. The first regenerates both CSVs from the 3,040-bar snapshot including warm-up history. The other two check the signals and TradingView results.

```sh
python3 -B backtest.py
python3 -B validate.py
python3 -B reconcile.py
```

The local series.json rows contain Unix seconds, open, high, low, close, volume, bullish and bearish BPR detection flags, bullish and bearish BPR retest flags, the IFVG creation flag and the FVG last-bar flag. The snapshot is for private review.
