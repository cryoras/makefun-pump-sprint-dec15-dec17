# Pump.fun 6H Paper Sprint (Dec 15) bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/cryoras/makefun-pump-sprint-dec15-dec17/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/cryoras/makefun-pump-sprint-dec15-dec17/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Delayed crowd confirmation paper-trading bot for the make.fun
`pumpfun-replay` template (`pumpfun-forward-6h`, ranked by net PnL, 10 SOL
paper capital, at most 5 open positions).

It never buys a curve younger than 150 slots. A curve earns a small first
buy only when a 75-slot tape window shows a crowd rather than one wallet:
net SOL inflow, at least five distinct buyers, no buyer above 55% of buy
SOL, sells small next to buys, and price rising near its window high
without having gone vertical. Size is pyramided into strength in capped
chunks while net inflow persists. Exits are a stop loss against cost, a
trailing stop after the position has been up, a time stop, and a hard hold
cap. A rejected or failed sell is retried on later batches until the
holding is flat, and the total number of distinct mints ever attempted is
capped so retries and re-entries cannot churn the account through fees. A
late probe mode only fires if the 20-coin guardrail is at risk.

Run it the way the grader does:

```sh
node main.ts
```

It speaks `agent-fun/replay/v2` on stdin/stdout via the vendored SDK shim
in `vendor/makefun-bot.ts`. Deterministic: no clock, no randomness, no
network.

Built for make.fun.
