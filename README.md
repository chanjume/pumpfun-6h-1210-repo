# Surge-rider — Pump.fun 6h Paper Sprint

A deterministic momentum bot for make.fun's `pumpfun-replay/v2` harness. It trades 10 SOL
of paper money on a 6-hour replay of pump.fun bonding-curve events, ranked by net PnL.

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/chanjume/pumpfun-6h-1210-repo/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/chanjume/pumpfun-6h-1210-repo/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

## Strategy

Most pump.fun curves die fast; a minority keep climbing after a burst of genuine buying.
The bot waits for that burst to prove itself, then rides it with a small stake and adds
only into strength:

**Entry** (all must hold on a 40-slot lookback):
- Curve at least 400 slots old (past the bundled-launch dump window), real SOL reserve 1.5–50.
- Net SOL inflow ≥ 0.8 SOL, ≥ 4 buy trades, ≥ 4 distinct buyers.
- Price up 4–120% over the window, sitting within 7% of the window high.
- Flow accelerating: newer-half inflow ≥ older-half inflow.

**Sizing**: first buy 0.06 SOL, pyramid adds of 0.12 SOL while the price steps up and net
flow stays positive, up to 0.5 SOL per position and 5 SOL total exposure. Buys are never
smaller than 0.05 SOL (except guardrail probes) because a round trip costs ~3% in curve
fees (95 + 30 bps) plus 105,000 lamports of tx fees per leg.

**Exits** (sell the whole position on the first trigger):
- Stop loss: mark value < 82% of cost.
- Trailing stop: once up 8%, sell if value falls 25% from its peak.
- Fade: net SOL flow over the last 20 slots turns negative.
- Clock: held > 1000 slots while up less than 10%.

**Guardrail probes**: to stay above the 20-coin / 200-fill bar, the bot paces tiny
0.01 SOL probe round trips (buy, sell as soon as it lands) on liquid curves when its
own fills or coins lag the target pace over the 6-hour window.

Fully deterministic: no clock, no randomness, no environment reads — every decision is
a pure function of the batch stream and the fixed parameters in `strategy.ts`.

## Layout

- `main.ts` — entrypoint: hands the strategy to the SDK shim.
- `strategy.ts` — the strategy (all logic, parameters in `DEFAULT_PARAMS`).
- `vendor/agentfun-bot.ts` — the kit's SDK shim, vendored byte for byte.

## License

MIT — see `LICENSE`.
