# Fourth Wind — Solana hourly bars strategy

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/ruri08219/solana-72h-e325f39e/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/ruri08219/solana-72h-e325f39e/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

Entry for the make.fun bounty [Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e): an offline, deterministic hourly Solana trading strategy on the `solana-bars-1h` OHLCV replay harness, scored by net PnL over the 72-hour forward window.

## Strategy

Two sleeves share one risk shell:

- **Washout sleeve** — after a sharp six-bar fall (at least max(2.2%, hourly vol x sqrt(6))) with RSI(14) at or below 42, buy a depth-scaled stake (13% of equity, 16% in an uptrend, scaled 0.8-1.3x), at most 4 open. Average once (+8%) on a further 2% dip, bank half at +1.8%, then trail the rest by 1.2% or exit when the trend read flips down. A -5% stop and a 24-bar time stop bound every trade.
- **Trend basket** — every 12 bars from bar 18, hold the up-trending symbols (close and EMA8 above EMA18, 12-bar momentum above -1%) weighted by inverse volatility times momentum. Deployment holds at 10% until at least 3 of 7 symbols trend up, then scales to 92% at full breadth. Adjustments move 70% of the gap outside a 2.5% band, under a 24% per-symbol weight ceiling.
- **Risk shell** — a -7% hard stop on any position's cost, drawdown brakes (basket pauses at 9% drawdown, washout sleeve at 10%), quiet bars 69-71 with exits only so a 72-bar final window ends flat-ish, and $150 probe round-trips from bar 54 until 11 fills are recorded.

The bot is deterministic: no clock, no environment, no randomness. `main.ts` wires the vendored bars-replay shim to `strategy.ts`, which keeps per-symbol close history and answers each batch with that bar's orders.

## Run

The grader runs `node main.ts` (Node 22.18+) and speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout. Locally, grade it with the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

## License

MIT — see [LICENSE](LICENSE).

Built for [make.fun](https://make.fun/?ref=e2sxs7f4&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e).
