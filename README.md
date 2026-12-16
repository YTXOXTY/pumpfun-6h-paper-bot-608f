# pumpfun-6h-paper-bot-608f

[![make.fun · u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/YTXOXTY/pumpfun-6h-paper-bot-608f/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/YTXOXTY/pumpfun-6h-paper-bot-608f/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

Defensive dispersed-crowd momentum bot for the Pump.fun 6H Paper Trading
Sprint replay (10 SOL paper capital, final window unseen). It buys only
when buying is both strong and spread out over a 6-slot window: at least
8 distinct non-creator buyers across at least 2 slots (one-slot bundles
are excluded), 5.5 SOL net non-creator inflow, top buyer at most 35% and
top two at most 55% of gross buying, at least 3 buyers of 0.1 SOL or
more, sell pressure at most 35% of buying, price 1.25x-8x the create
price, real reserve at least 5 SOL, and the creator has not sold.

The main defence is tight buy slippage (0.7%): fills that would chase a
price that already ran or dumped during the 2-slot latency reject
instead of filling at the top. Up to two confirming adds, each only
into strength, 1.0 SOL per-coin cap, +10% take-profit, -30% stop,
220-slot time stop, immediate exit on a creator sell,
one round trip per coin, and failed sells are retried rather than
leaving a position stuck. Deterministic: no clock, no randomness; the
hello/batch/orders/slot stream is the only input.
