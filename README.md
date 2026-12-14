# Second-Wave Reclaim — Pump.fun 6H Paper Sprint (Dec 14)

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Nghyuu/pumpfun-dec14-entry-1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Nghyuu/pumpfun-dec14-entry-1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness (10 SOL paper,
max 5 open positions, buys capped at 100 bps of a coin's real reserve, 2-slot latency).

## Strategy

**Main sleeve — pullback-reclaim on seasoned curves.** Most pump.fun curves die young, and the
vertical part of a move is untradeable after fees and latency. The bot only trades curves that
are seasoned in both senses that mattered on the dev window: 12–60 SOL of real reserve already
gathered, and 15 minutes to 2 hours old. It waits for a ≥12% pullback from the 10-minute high,
then buys the early reclaim (price 2–10% off the 4-minute low) while the tape is still quiet
and sellers dominate recent flow — seller exhaustion, not chasing a bounce. Size is ~0.98% of
the coin's real reserve, capped at 0.65 SOL. Exits are mechanical: take-profit +20%, stop-loss
−11%, a trailing stop after +10%, a stale-trade exit, and a 30-minute time stop. At most 3 main
positions run at once.

**Scalp sleeve — guardrail insurance.** The competition requires a round trip of ≥0.01 SOL on
at least 20 distinct coins in 6 hours. If the pace of distinct round-tripped coins falls behind
a path to ~25, tiny (~0.011 SOL) fast trades (TP/SL ±2%, 90-second max hold) on younger coins
fill the gap. Scalps are fenced off from main-sleeve territory (aged, reserve-rich coins) and
from the last two book slots — on the dev window, unfenced scalps stole the main sleeve's coins
and slots and erased its edge.

Time is measured in event block times (not slots), and the 6-hour window is treated as a
repeating cycle, so pacing behaves the same on the 24-hour dev window and the 6-hour final.
Everything is deterministic: no wall clock, no randomness in decisions.

## Layout

- `main.ts` — entrypoint; wires the strategy into the SDK shim.
- `strategy.ts` — all trading logic and parameters.
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored byte for byte.
- `tools/sim.ts` — offline replay simulator (curve math, fees, latency, caps, failed txs).
- `tools/backtest.ts` — full-24h + four 6h slices + 2× fees report on the kit dev dataset.
- `tools/sweep.ts` — parameter sweep helper used for tuning.

## Backtest (kit dev window, local simulator)

```
node tools/backtest.ts <kit dir>
```

See the entry notes for the final numbers; slices clear the 20-coin guardrail with margin.
