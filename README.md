# Pump.fun 6H Paper Sprint — Momentum-Filter Sniper

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/yuyan5319-crypto/makefun-u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/yuyan5319-crypto/makefun-u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the make.fun `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; no real funds.

## Strategy

Most new pump.fun coins dump within minutes, but a small share runs hard. The bot
buys only launches that already show real organic demand shortly after creation,
sizes small, takes profit fast, cuts losers faster, and never holds long enough
to ride a slow bleed to zero:

- **Entry (age 2–150 slots after creation):** real SOL reserve 0.5–40 SOL,
  creator's own create-slot buy ≤ 1 SOL, creator has not sold, ≥ 8 trades and
  ≥ 5 distinct non-creator buyers, sells by others ≤ 15% of buys, price already
  up 20–80% from creation (flat coins never produced a +50% runner on the dev
  window), net SOL flowing in over the last 20 slots with ≥ 3 distinct buyers,
  price within 15% of the window high.
- **Size:** 0.08 SOL per coin, capped at 1% of the curve's real SOL reserve
  (the harness cap), minimum 0.01 SOL per buy.
- **Exits:** take profit +15%, stop loss −10%, trailing stop once up 20%,
  max hold 300 slots (~2 minutes), exit at once if the creator sells, exit if
  the coin goes 400 slots without a trade. Completed curves are closed by the
  replay.

Everything is deterministic: the same batches always produce the same orders.
Stdlib only, no network, no clock, no randomness. The strategy was tuned on the
kit's dev window with a local replay simulator and verified with
`grade-local`; on dev it is slightly profitable (+0.013 SOL, 80 round trips
over 80 coins, 31 wins) with a 1.06% max drawdown. Honest caveat: the edge is
thin and regime-dependent — see the tuning note in `main.ts`.

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 NDJSON on stdin/stdout
```

## Files

- `main.ts` — the whole bot: protocol loop + strategy.
- `LICENSE` — MIT.
- `.makefun/owner.json` — claim file naming the payout wallet.
