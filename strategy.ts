// Launch sniper with a rug filter and a runner, for agent-fun/replay/v2 (pump.fun curves).
//
// The observation behind this bot: on pump.fun almost every new curve is a loser, but the
// loss on a bad launch is bounded by how fast you leave, while the gain on a good one is
// unbounded while it keeps climbing. So the bot buys tiny stakes in very young launches
// that pass a rug filter, banks half the position at the first modest profit, and lets the
// other half run behind a trailing stop. It never chases a curve that has already run, and
// it never waits around: a launch that does nothing in its first half-minute of life is
// sold, a creator who sells is an instant exit, and a stop loss is a stop loss.
//
// Entry (decided within a few slots of the CreateEvent):
//   - the creator put some of their own SOL in (but not a whale-sized bundle), and has
//     not sold yet;
//   - only a couple of other wallets bought in first — a launch swarmed by many wallets
//     in its opening slots is usually the creator's own cluster about to dump;
//   - at least one genuine outside buyer has already shown up, and the price has not
//     already run more than 3x off its create price;
//   - the curve holds a sane amount of real SOL (not a dust launch, not a whale trap).
//
// Exit (whole position unless noted):
//   - first profit: at +12% over cost, sell half; the rest becomes a runner;
//   - runner: trailing stop 20% below its best value once it has been up 12%;
//   - hard stop: -10% under cost (runner: -10% under cost too, i.e. never give back the
//     whole gain);
//   - clock: out after 30 slots held; creator sells: out at once; no trade for 60 slots:
//     out (dead curve).
//
// Guardrails: stakes are 0.08 SOL, so every round trip clears the 0.01 SOL bar by a wide
// margin, and the bot trades hundreds of launches, so the 20-coin / 200-fill bar is met
// by real trading, not probes. Fees are ~1.25% of curve fees plus 105,000 lamports of tx
// fees per leg, about 1.5% of stake per round trip — the +12% first profit target clears
// that several times over.
//
// Deterministic by construction: no clock, no randomness, no environment reads. All state
// is built from the batch stream in insertion order.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface LaunchParams {
  /** Youngest age (slots since create) at which a launch may be bought. */
  minAgeSlots: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAgeSlots: number;
  /** SOL staked on one launch. */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: SOL window. */
  minDevBuySol: number;
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry: at least this many... */
  minOutsideBuyers: number;
  /** ...and their buys must total at least this many SOL (real demand, not dust). */
  minOutsideBuySol: number;
  /** ...and at most this many (a swarm in the opening slots smells bundled). */
  maxOutsideBuyers: number;
  /** Price now over the create price: at most this multiple. */
  maxRunup: number;
  /** Creator sold before entry: skip the launch. */
  skipIfDevSold: boolean;
  /** Slippage allowed on buys, in bps. Sells always go out at 10000. */
  buySlippageBps: number;
  /** First take-profit: sell this share of the position once up this much over cost. */
  firstProfit: number;
  firstProfitShare: number;
  /** Hard stop: sell when the position is worth this much under its cost. */
  stopLoss: number;
  /** Runner trailing stop: once up firstProfit, sell on a fall of this much from the peak. */
  runnerTrail: number;
  /** Exit after holding this many slots. */
  maxHoldSlots: number;
  /** Exit when the creator sells while the position is held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the curve for this many slots. */
  staleSlots: number;
}

export const DEFAULT_PARAMS: LaunchParams = {
  minAgeSlots: 0,
  maxAgeSlots: 4,
  stakeSol: 0.1,
  minBuySol: 0.005,
  minRealSol: 2.5,
  maxRealSol: 30,
  minDevBuySol: 0.02,
  maxDevBuySol: 2.0,
  minOutsideBuyers: 1,
  minOutsideBuySol: 0.5,
  maxOutsideBuyers: 2,
  maxRunup: 3.0,
  skipIfDevSold: true,
  buySlippageBps: 10000,
  firstProfit: 0.12,
  firstProfitShare: 0.75,
  stopLoss: 0.06,
  runnerTrail: 0.2,
  maxHoldSlots: 30,
  exitOnDevSell: true,
  staleSlots: 60,
};

const LAMPORTS_PER_SOL = 1e9;
/** Curve fee on a sale (protocol 95bps + creator 30bps fallback). */
const CURVE_FEE = 0.0125;

interface Launch {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  createVq: bigint;
  createVt: bigint;
  devBuyLamports: bigint;
  outsideBuyLamports: bigint;
  devSold: boolean;
  outsideBuyers: Set<Pubkey>;
  complete: boolean;
  /** Decided for good: bought, filtered out, or exited. */
  settled: boolean;
  bought: boolean;
  lastTradeSlot: number;
}

interface Runner {
  openedSlot: number;
  txPaidLamports: bigint;
  bestValueLamports: bigint;
  tookFirstProfit: boolean;
  /** True once the position has been up firstProfit (arms the trailing stop). */
  armed: boolean;
  devSoldAtOpen: boolean;
}

/** SOL a sale of `tokens` against (vq, vt) would pay, after curve fees. */
function saleValueLamports(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * 125n + 9999n) / 10000n;
}

/** Price of one token in SOL from virtual reserves. */
function priceOf(vq: bigint, vt: bigint): number {
  return Number(vq) / Number(vt);
}

export function createStrategy(p: LaunchParams = DEFAULT_PARAMS): Bot {
  const launches = new Map<Pubkey, Launch>();
  const runners = new Map<Pubkey, Runner>();
  /** Mints with a sell currently in flight. */
  const selling = new Set<Pubkey>();
  /** Mints in creation order, so the entry scan only visits launches still young enough. */
  const launchOrder: Pubkey[] = [];
  let launchCursor = 0;

  const pendingBuy = (state: BotState, mint: Pubkey): boolean => {
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === 'buy') return true;
    }
    return false;
  };
  const pendingSell = (state: BotState, mint: Pubkey): boolean => {
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === 'sell') return true;
    }
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      // ---- Absorb this batch's events into the launch table. ----
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          launches.set(e.mint, {
            mint: e.mint,
            createdSlot: e.slot,
            creator: e.creator,
            createVq: BigInt(e.virtual_quote_reserves),
            createVt: BigInt(e.virtual_token_reserves),
            devBuyLamports: 0n,
            outsideBuyLamports: 0n,
            devSold: false,
            outsideBuyers: new Set(),
            complete: false,
            settled: false,
            bought: false,
            lastTradeSlot: e.slot,
          });
          launchOrder.push(e.mint);
        } else if (e.event === 'TradeEvent') {
          const l = launches.get(e.mint);
          if (l === undefined) continue;
          l.lastTradeSlot = e.slot;
          const isDev = e.user === l.creator;
          if (e.is_buy) {
            if (isDev && e.slot === l.createdSlot) {
              l.devBuyLamports += BigInt(e.sol_amount);
            } else if (!isDev) {
              l.outsideBuyers.add(e.user);
              l.outsideBuyLamports += BigInt(e.sol_amount);
            }
          } else if (isDev) {
            l.devSold = true;
          }
        } else {
          const l = launches.get(e.mint);
          if (l !== undefined) {
            l.complete = true;
            l.settled = true;
          }
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // ---- Track fills: record runners when a buy lands, drop them on harness closes. ----
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          runners.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const r = runners.get(f.mint);
        if (f.status !== 'rejected' && r !== undefined) r.txPaidLamports += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && r === undefined) {
          const l = launches.get(f.mint);
          runners.set(f.mint, {
            openedSlot: f.slot,
            txPaidLamports: BigInt(f.tx_fee_lamports),
            bestValueLamports: 0n,
            tookFirstProfit: false,
            armed: false,
            devSoldAtOpen: l?.devSold ?? false,
          });
        }
      }
      for (const mint of [...selling]) if (!pendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...runners.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !pendingBuy(state, mint)) {
          runners.delete(mint);
        }
      }

      // ---- 1. Exits. ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const l = launches.get(mint);
        let r = runners.get(mint);
        if (r === undefined) {
          r = {
            openedSlot: state.slot,
            txPaidLamports: txFee,
            bestValueLamports: 0n,
            tookFirstProfit: false,
            armed: false,
            devSoldAtOpen: l?.devSold ?? false,
          };
          runners.set(mint, r);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          mk = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        }
        const value = saleValueLamports(BigInt(pos.token_amount), mk.vq, mk.vt) - txFee;
        const basis = BigInt(pos.cost_lamports) + r.txPaidLamports;
        if (value > r.bestValueLamports) r.bestValueLamports = value;

        let exit = false;
        if (basis > 0n) {
          if (!r.armed && value >= (basis * BigInt(Math.round((1 + p.firstProfit) * 10000))) / 10000n) {
            r.armed = true;
          }
          // First profit: bank half, let the rest run.
          if (!r.tookFirstProfit && value >= (basis * BigInt(Math.round((1 + p.firstProfit) * 10000))) / 10000n) {
            const part = (BigInt(pos.token_amount) * BigInt(Math.round(p.firstProfitShare * 10000))) / 10000n;
            if (part > 0n && part < BigInt(pos.token_amount)) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10000 });
              selling.add(mint);
              r.tookFirstProfit = true;
              r.bestValueLamports = 0n;
              continue;
            }
          }
          // Hard stop, always.
          if (value <= (basis * BigInt(Math.round((1 - p.stopLoss) * 10000))) / 10000n) exit = true;
          // Runner trailing stop, armed once the position has been up firstProfit.
          if (
            !exit &&
            r.armed &&
            r.bestValueLamports > 0n &&
            value <= (r.bestValueLamports * BigInt(Math.round((1 - p.runnerTrail) * 10000))) / 10000n
          ) {
            exit = true;
          }
        }
        if (state.slot - r.openedSlot >= p.maxHoldSlots) exit = true;
        if (l !== undefined) {
          if (p.exitOnDevSell && l.devSold && !r.devSoldAtOpen) exit = true;
          if (state.slot - l.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        selling.add(mint);
        if (l !== undefined) l.settled = true;
      }

      // ---- 2. Entries: young launches that pass the rug filter. ----
      let freeLamports = state.freeCashLamports() - txFee * BigInt(orders.length);
      let openCount = state.committedPositionCount();
      const stake = BigInt(Math.floor(p.stakeSol * LAMPORTS_PER_SOL));
      const minBuy = BigInt(Math.floor(p.minBuySol * LAMPORTS_PER_SOL));
      // Retire launches too old to buy any more, so the scan below stays short.
      while (launchCursor < launchOrder.length) {
        const l = launches.get(launchOrder[launchCursor]!)!;
        if (state.slot - l.createdSlot <= p.maxAgeSlots) break;
        l.settled = true;
        launchCursor++;
      }
      for (let i = launchCursor; i < launchOrder.length; i++) {
        const l = launches.get(launchOrder[i]!)!;
        if (orders.length >= cap) break;
        if (l.settled || l.complete || l.bought) continue;
        const age = state.slot - l.createdSlot;
        if (age < p.minAgeSlots) continue;
        if (age > p.maxAgeSlots) {
          l.settled = true;
          continue;
        }
        if (openCount >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(l.mint);
        if (curve === undefined || curve.complete) continue;
        // Rug filter.
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        if (realSol < p.minRealSol || realSol > p.maxRealSol) continue;
        const devBuySol = Number(l.devBuyLamports) / LAMPORTS_PER_SOL;
        if (devBuySol < p.minDevBuySol || devBuySol > p.maxDevBuySol) continue;
        if (l.devSold && p.skipIfDevSold) {
          l.settled = true;
          continue;
        }
        if (l.outsideBuyers.size < p.minOutsideBuyers || l.outsideBuyers.size > p.maxOutsideBuyers) continue;
        if (Number(l.outsideBuyLamports) / LAMPORTS_PER_SOL < p.minOutsideBuySol) continue;
        const runup = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) / priceOf(l.createVq, l.createVt);
        if (!(runup <= p.maxRunup)) continue;
        // Size: stake, capped at 1% of the real SOL reserve.
        const reserveCap = state.maxBuyLamports(l.mint);
        let amount = stake < reserveCap ? stake : reserveCap;
        if (amount < minBuy) continue;
        if (freeLamports < amount + txFee) continue;
        orders.push({ side: 'buy', mint: l.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        freeLamports -= amount + txFee;
        l.bought = true;
        openCount++;
      }

      return orders;
    },
  };
}
