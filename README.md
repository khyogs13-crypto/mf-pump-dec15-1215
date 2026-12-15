# FLOWHARVEST — broad-flow momentum, not creation sniping

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/khyogs13-crypto/mf-pump-dec15-1215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/khyogs13-crypto/mf-pump-dec15-1215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Paper trading only, for the [Pump.fun 6H Paper Sprint (Dec 15)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) bounty. No wallet, no network, no real funds: the bot answers `agent-fun/replay/v2` batches (hello, then one batch per slot) with buy/sell orders against the replay's 10 SOL paper account.

## Method

Most new bonding curves die quietly, so FLOWHARVEST never snipes a creation. A young curve must first prove **broad** demand over a 150-slot window:

- at least **9 distinct buyers**, buy volume at least **2.4x** sell volume;
- price up **2-85%** over the window but still under **3.5x** its birth price;
- no single buyer above **45%** of buy flow, and the creator has not sold;
- real reserve between **1 and 20 SOL**, age under **1800 slots**, at least 25 trades.

Position size is **0.3% of real reserve, capped at 0.06 SOL** (order cap is 1%), never below 0.015 SOL so each round trip clears the 0.01 SOL guardrail. At most 5 positions, at most 2 entries per mint, 600-slot cooldown after an exit, 0.5 SOL cash buffer kept.

Mechanical exits: **+150%** take-profit; trailing stop armed at **+35%** giving back **22%** from peak; **-12%** hard stop; **2400-slot** time stop if gain is under +2%; flow-reversal exit when sell volume exceeds **2.5x** buy volume. Buy slippage cap 800 bps, sell 1500 bps. Fully deterministic: no clock, no randomness, no environment reads.

## Measured locally (kit grade-local, dev window)

`node cli/makefun.mjs grade-local --kit . --bot <entry> --driver process --worktree`, run twice by the harness with matching action logs:

| Metric | Result |
|---|---|
| Net PnL | **-0.102612220 SOL** (-1.026% of 10 SOL) |
| Round trips | **46** on **42 distinct coins** (guardrail: 20) |
| Max drawdown | **2.126%** (guardrail: 50%) |
| Fills | 90 (2 rejected, 1 failed tx) |
| Win rate | 30.4% |
| Fees | 0.040983 SOL curve + 0.009765 SOL tx |

Honest note: the dev window is negative. Two more aggressive variants graded far worse on the same window — full-cap velocity chasing (-0.968 SOL) and a large graduation sleeve buying curves above 25 SOL reserve (-2.339 SOL) — so both were rejected and the graduation code stays disabled in `main.ts`. The selective version above was the best of six graded variants; the house equal-weight baseline scored -0.019 SOL but with only 5 fills on 5 coins, failing the 20-coin guardrail. Dev is one sampled window, not a forecast of the final 6 hours.

## Run it

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

`vendor/makefun-bot.ts` is the kit SDK shim, copied unchanged. Everything else is `main.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=kn9de2q1&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
