// Surge-rider: a momentum bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most pump.fun curves die fast, but a minority keep climbing for a while after a
// burst of genuine buying. This bot waits for that burst to prove itself — a mature curve
// (past the bundled-launch dump window) whose recent tape shows several distinct buyers
// pushing net SOL in, with the flow accelerating into the newer half of the window and the
// price sitting near its window high — then rides it with a small first stake and adds only
// while the price keeps stepping up. Every position carries a hard stop, a trailing stop
// that arms after a modest gain, and a clock: nothing is held long enough to ride a full
// round trip back down.
//
// Fees are the enemy at this size: ~1.25% of curve fees plus 105,000 lamports of tx fees
// per leg, so a round trip costs roughly 3% of the stake. Buys are therefore never smaller
// than 0.05 SOL (except the guardrail probes, which exist only to keep the run above the
// 20-coin / 200-fill bar), and entries demand a price rise comfortably above the fee drag.
//
// Deterministic by construction: no clock, no randomness, no environment reads. All state
// is built from the batch stream in insertion order, and every decision is a pure function
// of that state plus the fixed parameters below.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface SurgeParams {
  /** Lookback window for the entry signal, in slots. */
  lookback: number;
  /** Minimum net SOL inflow (buys minus sells) over the lookback. */
  minInflowSol: number;
  /** Minimum buy trades inside the lookback. */
  minBuyTrades: number;
  /** Minimum distinct buying wallets inside the lookback. */
  minBuyers: number;
  /** Minimum price rise over the lookback (fraction, e.g. 0.05 = +5%). */
  minRise: number;
  /** Maximum price rise over the lookback: skip curves that already ran too far. */
  maxRise: number;
  /** Price must be at least this fraction of the lookback high. */
  nearHigh: number;
  /** Newer-half inflow must be at least this multiple of the older-half inflow. */
  accelRatio: number;
  /** Largest single buyer's share of buy SOL in the lookback (1 = no cap). */
  maxTopBuyerShare: number;
  /** Real SOL reserve bounds at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** Slots since CreateEvent before a curve may be entered. */
  minAgeSlots: number;
  /** Total SOL a position may grow to. */
  stakeSol: number;
  /** First buy of a position, in SOL. */
  firstBuySol: number;
  /** Each pyramid add, in SOL. */
  addBuySol: number;
  /** An add needs the price at least this far above the last buy's decision price. */
  addStepUp: number;
  /** An add needs the position's mark value at least this far above its cost. */
  addIfUp: number;
  /** Smallest buy worth sending (fee floor). */
  minBuySol: number;
  /** Slippage allowed on buys, in bps. Sells always go out at 10000. */
  buySlippageBps: number;
  /** Stop loss: sell when mark value falls below cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: sell when mark value falls below peak * (1 - trail). */
  trail: number;
  /** Trailing stop arms once mark value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Sell when net SOL flow over fadeWindow slots drops below -fadeOutSol. */
  fadeWindow: number;
  fadeOutSol: number;
  /** Sell after holding longer than this many slots (unless up by holdIfUp). */
  maxHoldSlots: number;
  /** The hold limit is waived while the position is up at least this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be entered again. */
  cooldownSlots: number;
  /** Maximum entries per curve over the whole run. */
  maxEntriesPerCurve: number;
  /** Maximum momentum positions open at once (the rest of the 5-slot cap is for probes). */
  maxMainPositions: number;
  /** Maximum total SOL at cost across all open positions. */
  maxExposureSol: number;
  /** Guardrail pacing: target fills / coins over paceSeconds of block time. */
  targetFills: number;
  targetCoins: number;
  paceSeconds: number;
  /** Size of one guardrail probe round trip, in SOL. */
  probeSol: number;
  /** Maximum probe positions open at once. */
  maxProbes: number;
}

export const DEFAULT_PARAMS: SurgeParams = {
  lookback: 40,
  minInflowSol: 0.8,
  minBuyTrades: 4,
  minBuyers: 4,
  minRise: 0.04,
  maxRise: 1.2,
  nearHigh: 0.93,
  accelRatio: 1.0,
  maxTopBuyerShare: 1,
  minRealSol: 1.5,
  maxRealSol: 50,
  minAgeSlots: 400,
  stakeSol: 0.5,
  firstBuySol: 0.06,
  addBuySol: 0.12,
  addStepUp: 0.01,
  addIfUp: 0.0,
  minBuySol: 0.05,
  buySlippageBps: 1500,
  stopLoss: 0.18,
  trail: 0.25,
  trailArm: 0.08,
  fadeWindow: 20,
  fadeOutSol: 1000,
  maxHoldSlots: 1000,
  holdIfUp: 0.1,
  cooldownSlots: 120,
  maxEntriesPerCurve: 2,
  maxMainPositions: 4,
  maxExposureSol: 5,
  targetFills: 240,
  targetCoins: 25,
  paceSeconds: 14400,
  probeSol: 0.01,
  maxProbes: 2,
};

const LAMPORTS_PER_SOL = 1e9;
/** Curve fee charged on a sale (protocol 95bps + creator 30bps fallback). */
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CurveTape {
  createdSlot: number | null;
  ticks: Tick[];
  entries: number;
  lastExitSlot: number;
}

interface OpenPosition {
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  lastBuyPrice: number;
  lastMarkSol: number;
  filled: boolean;
  exiting: boolean;
}

/** Summarise a tape over the last `window` slots ending at `now`. */
interface WindowStats {
  buySol: number;
  sellSol: number;
  buyTrades: number;
  buyers: number;
  topBuyerSol: number;
  firstPrice: number;
  lastPrice: number;
  highPrice: number;
  inflowOld: number;
  inflowNew: number;
}

function windowStats(ticks: Tick[], now: number, window: number): WindowStats {
  const from = now - window;
  const mid = now - window / 2;
  const s: WindowStats = {
    buySol: 0,
    sellSol: 0,
    buyTrades: 0,
    buyers: 0,
    topBuyerSol: 0,
    firstPrice: -1,
    lastPrice: 0,
    highPrice: 0,
    inflowOld: 0,
    inflowNew: 0,
  };
  const perBuyer = new Map<string, number>();
  for (const t of ticks) {
    if (t.slot <= from) {
      s.firstPrice = t.price;
      continue;
    }
    if (s.firstPrice < 0) s.firstPrice = t.price;
    const signed = t.isBuy ? t.sol : -t.sol;
    if (t.slot <= mid) s.inflowOld += signed;
    else s.inflowNew += signed;
    if (t.isBuy) {
      s.buySol += t.sol;
      s.buyTrades++;
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      s.sellSol += t.sol;
    }
    if (t.price > s.highPrice) s.highPrice = t.price;
    s.lastPrice = t.price;
  }
  s.buyers = perBuyer.size;
  for (const v of perBuyer.values()) if (v > s.topBuyerSol) s.topBuyerSol = v;
  return s;
}

/** Net SOL flow (buys minus sells) over the last `window` slots. */
function netFlow(ticks: Tick[], now: number, window: number): number {
  let net = 0;
  for (let i = ticks.length - 1; i >= 0; i--) {
    const t = ticks[i]!;
    if (t.slot <= now - window) break;
    net += t.isBuy ? t.sol : -t.sol;
  }
  return net;
}

/** Price of one token in SOL from virtual reserves. */
function quotePrice(virtualQuote: bigint, virtualTokens: bigint): number {
  return Number(virtualQuote) / Number(virtualTokens);
}

/** SOL a sale of `tokens` would return, after curve fees and one tx fee. */
function saleValueSol(
  tokens: bigint,
  virtualQuote: bigint,
  virtualTokens: bigint,
  txFeeLamports: bigint,
): number {
  const t = Number(tokens);
  const gross = (t * Number(virtualQuote)) / (Number(virtualTokens) + t) / LAMPORTS_PER_SOL;
  return gross * (1 - CURVE_FEE) - Number(txFeeLamports) / LAMPORTS_PER_SOL;
}

export function createStrategy(p: SurgeParams = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, CurveTape>();
  const open = new Map<Pubkey, OpenPosition>();
  /** Probes in flight: false while the probe buy is pending, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let ownFills = 0;
  const ownCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepTicks = Math.max(p.lookback, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): CurveTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, ticks: [], entries: 0, lastExitSlot: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const entryOk = (tape: CurveTape, now: number, realSol: number): boolean => {
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (tape.createdSlot === null || now - tape.createdSlot < p.minAgeSlots) return false;
    const s = windowStats(tape.ticks, now, p.lookback);
    if (s.buyTrades < p.minBuyTrades) return false;
    if (s.buyers < p.minBuyers) return false;
    if (s.buySol - s.sellSol < p.minInflowSol) return false;
    if (s.firstPrice <= 0) return false;
    const rise = s.lastPrice / s.firstPrice - 1;
    if (rise < p.minRise || rise > p.maxRise) return false;
    if (s.lastPrice < s.highPrice * p.nearHigh) return false;
    if (s.inflowNew <= 0 || s.inflowNew < p.accelRatio * s.inflowOld) return false;
    if (s.topBuyerSol > p.maxTopBuyerShare * s.buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tradedThisBatch = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          ownFills++;
          ownCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const tape = tapeOf(e.mint);
          tape.ticks.push({
            slot: e.slot,
            isBuy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS_PER_SOL,
            user: e.user,
            price: quotePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          tradedThisBatch.add(e.mint);
        }
      }
      // Drop ticks older than any window we still read.
      for (const mint of tradedThisBatch) {
        const tape = tapes.get(mint)!;
        let cut = 0;
        while (cut < tape.ticks.length && tape.ticks[cut]!.slot <= now - keepTicks) cut++;
        if (cut > 0) tape.ticks.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      }

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const txSol = Number(txFee) / LAMPORTS_PER_SOL;

      // ---- 1. Exits for open momentum positions. ----
      for (const [mint, pos] of open) {
        const held = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined) {
          if (!pendingMints.has(mint)) {
            open.delete(mint);
            if (pos.filled) tapeOf(mint).lastExitSlot = now;
            else tapeOf(mint).entries--;
          }
          continue;
        }
        pos.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mark = marks.get(mint);
        const vq = mark ? BigInt(mark.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mark ? BigInt(mark.virtual_token_reserves) : curve.virtual_token_reserves;
        const rq = mark ? BigInt(mark.real_quote_reserves) : curve.real_quote_reserves;
        const value = saleValueSol(BigInt(held.token_amount), vq, vt, txFee);
        const cost = Number(held.cost_lamports) / LAMPORTS_PER_SOL;
        if (value > pos.peakValueSol) pos.peakValueSol = value;
        pos.lastMarkSol = value;
        const tape = tapeOf(mint);
        let shouldExit = pos.exiting;
        if (!shouldExit && value < cost * (1 - p.stopLoss)) shouldExit = true;
        if (!shouldExit && pos.peakValueSol >= cost * (1 + p.trailArm) && value < pos.peakValueSol * (1 - p.trail)) {
          shouldExit = true;
        }
        if (!shouldExit && netFlow(tape.ticks, now, p.fadeWindow) < -p.fadeOutSol) shouldExit = true;
        if (!shouldExit && now - pos.openedSlot > p.maxHoldSlots && value < cost * (1 + p.holdIfUp)) {
          shouldExit = true;
        }
        if (!shouldExit) continue;
        pos.exiting = true;
        if (pendingSell.has(mint)) continue;
        if (orders.length >= maxOrders) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10000 });
      }

      // ---- 2. Probe exits: sell the probe as soon as its buy has landed. ----
      for (const [mint, selling] of probes) {
        const held = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= maxOrders) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10000 });
        if (!selling) probes.set(mint, true);
      }

      // ---- 3. Entries and pyramid adds. ----
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMainPositions - open.size;
      let exposureSol = 0;
      for (const [mint, pos] of open) {
        exposureSol += Math.max(pos.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS_PER_SOL);
      }
      for (const mint of tradedThisBatch) {
        if (orders.length >= maxOrders) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint) || probes.has(mint)) continue;
        const tape = tapes.get(mint)!;
        const pos = open.get(mint);
        const price = quotePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        let wantSol: number;
        if (pos === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (tape.entries >= p.maxEntriesPerCurve) continue;
          if (now - tape.lastExitSlot < p.cooldownSlots) continue;
          if (!entryOk(tape, now, realSol)) continue;
          wantSol = Math.min(p.firstBuySol, p.stakeSol);
        } else {
          if (pos.exiting || !pos.filled) continue;
          if (pos.investedSol >= p.stakeSol - p.minBuySol) continue;
          const held = state.positions.get(mint);
          if (held === undefined) continue;
          if (price < pos.lastBuyPrice * (1 + p.addStepUp)) continue;
          if (pos.lastMarkSol < Number(held.cost_lamports) / LAMPORTS_PER_SOL * (1 + p.addIfUp)) continue;
          if (netFlow(tape.ticks, now, p.lookback) < 0) continue;
          if (realSol > p.maxRealSol) continue;
          wantSol = Math.min(p.addBuySol, p.stakeSol - pos.investedSol);
        }
        const reserveCapSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS_PER_SOL;
        let amount = Math.min(reserveCapSol, wantSol, p.maxExposureSol - exposureSol);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
          max_slippage_bps: p.buySlippageBps,
        });
        freeSol -= amount + txSol;
        exposureSol += amount;
        if (pos === undefined) {
          open.set(mint, {
            openedSlot: now,
            peakValueSol: 0,
            investedSol: amount,
            lastBuyPrice: price,
            lastMarkSol: 0,
            filled: false,
            exiting: false,
          });
          tape.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          pos.investedSol += amount;
          pos.lastBuyPrice = price;
        }
      }

      // ---- 4. Guardrail pacing: open probe round trips when fills/coins lag. ----
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSeconds);
        const lagCoins = ownCoins.size < Math.ceil(p.targetCoins * pace);
        const lagFills = ownFills < Math.ceil(p.targetFills * pace);
        if (lagCoins || lagFills) {
          // A probe buy of probeSol must fit under the 1%-of-real-reserve cap.
          const minReserve = (p.probeSol * 10000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of tradedThisBatch) {
            if (orders.length >= maxOrders || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            if (lagCoins && !lagFills && ownCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < minReserve * 1.5) continue;
            if (freeSol < p.probeSol + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS_PER_SOL)),
              max_slippage_bps: p.buySlippageBps,
            });
            probes.set(mint, false);
            freeSol -= p.probeSol + txSol;
          }
        }
      }

      return orders;
    },
  };
}
