# Surge-rider — Pump.fun 6h Paper Sprint

A deterministic momentum bot for make.fun's `pumpfun-replay/v2` harness. It trades 10 SOL
of paper money on a 6-hour replay of pump.fun bonding-curve events, ranked by net PnL.

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/chanjume/pumpfun-6h-1210-repo/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/chanjume/pumpfun-6h-1210-repo/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

## Strategy

Most pump.fun curves die fast; a minority keep climbing after a burst of genuine buying.
The bot buys tiny stakes in very young launches that pass a rug filter, banks half the
position at the first modest profit, and lets the other half run behind a trailing stop:

**Entry** (decided within 4 slots of the CreateEvent):
- The creator put 0.02–2.0 SOL of their own in and has not sold yet.
- Only 1–2 other wallets bought in first — a launch swarmed by many wallets in its
  opening slots is usually the creator's own cluster about to dump.
- Price has not already run more than 3x off its create price; real SOL reserve 0.3–30.

**Exits**:
- First profit at +12% over cost: sell half, the rest becomes a runner.
- Runner trailing stop: 20% below its best value once up 12%.
- Hard stop: −10% under cost. Clock: out after 30 slots held.
- Creator sells: out at once. No trade for 60 slots: out (dead curve).

Stakes are 0.08 SOL, so every round trip clears the 0.01 SOL guardrail bar by a wide
margin, and the bot trades hundreds of launches, so the 20-coin / 200-fill bar is met
by real trading, not probes. Fees are ~1.25% of curve fees plus 105,000 lamports of tx
fees per leg, about 1.5% of stake per round trip — the +12% first profit target clears
that several times over.

Fully deterministic: no clock, no randomness, no environment reads — every decision is
a pure function of the batch stream and the fixed parameters in `strategy.ts`.

## Layout

- `main.ts` — entrypoint: hands the strategy to the SDK shim.
- `strategy.ts` — the strategy (all logic, parameters in `DEFAULT_PARAMS`).
- `vendor/agentfun-bot.ts` — the kit's SDK shim, vendored byte for byte.

## License

MIT — see `LICENSE`.
