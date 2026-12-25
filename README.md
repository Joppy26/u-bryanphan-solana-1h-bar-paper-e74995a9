# Solana 1H Bar Paper Sprint (Dec 25 Wave 2): Free Entry, Top 10 Paid

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/Joppy26/u-bryanphan-solana-1h-bar-paper-e74995a9/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/Joppy26/u-bryanphan-solana-1h-bar-paper-e74995a9/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)

Bounty: https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9

## Strategy

Defensive trend following on hourly bars, built to beat the equal-weight
buy-and-hold baseline rather than to maximise exposure. It holds a large
cash position, participates only partially in rising markets, and steps
aside in falling ones, with low turnover so fees and slippage stay small.

- Warmup bars only build close history; no orders are sent.
- First tradable bar: with at least 19 closes of history, if the mean
  18-bar return across symbols is below -1.5% it buys only a small core
  probe (SOL 7% and WETH 7% of equity). Otherwise it buys the top 3
  symbols by 18-bar return among those with a positive return, 18% of
  equity each (fewer if fewer are positive, the small core probe if none
  are). With less than 19 closes of history it buys a diversified core:
  SOL 14%, WETH 14%, JITOSOL 10%, RAY 10%, keeping the rest in cash.
- Rebalance every 12 tradable bars once 19 closes exist, plus one redeploy
  bar after a sell-only rebalance bar. If the mean 18-bar return is below
  -1.5%, all positions are sold and the bot stays in cash at later
  rebalances while that holds. Otherwise the wanted set is the top 3
  symbols with a positive 18-bar return; held names outside that set are
  sold only when their own 18-bar return is below -2%, and wanted names
  are topped up toward 18% of equity when the shortfall exceeds 4% of
  equity, keeping a 6% cash buffer and respecting the weight cap.
  Re-entry after a risk-off period happens through this same rebalance
  once the mean return recovers to -1.5% or better.
- Trailing stop: after 8 tradable bars, any position whose close falls
  more than 5.5% below its peak close since it was held is sold in full.
  Stop sells take priority and are the only orders that bar.
- Min-trades guard: on tradable bars 36, 48, 60, and 64, if filled plus
  pending trades are still below 10, it buys $120 of up to three symbols
  not already held (SOL, WETH, RAY, JITOSOL preferred), so the 8-trade
  guardrail stays reachable even through a long risk-off spell.

The bot is a single deterministic `main.ts` speaking the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout with only
`node:readline`: no clock, environment, randomness, or network, and all
amounts are handled as BigInt quote units.
