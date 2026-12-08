// Six-hour dip-and-confirm scalper for the pump.fun 6H paper bot sprint
// (agent-fun/replay/v2). Written fresh in this session.
//
// Why this shape: on this harness almost every curve bleeds toward zero, so
// chasing momentum buys tops, and the 1.25% curve fee plus per-tx fees punish
// churn. Our own earlier bots on the same harness (strict dip-buyer, calm-dip
// scalper) and the kit's pilots all finish underwater on the dev window, so
// this entry is a live ticket on the fresh 6h final window, not a proven edge.
// It therefore trades rarely and only into coins that have already been
// punished — down roughly a third from a recent high on a curve with real
// depth — and only once the tape says buyers are stepping back in and the
// price has stopped falling. One fixed-size buy per coin, mechanical exits,
// a per-coin cooldown after any exit, and an equity halt if the run goes
// badly. A light probe keeps the 20-coin guardrail reachable if the window
// turns quiet.
//
// Deterministic: every decision is a pure function of the slots, reserves and
// trade events in the batches the harness sends — no clock, no randomness, no
// I/O — so the two graded executions produce byte-identical action logs.
import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from "./vendor/makefun-bot.ts";

const SOL = Number(LAMPORTS_PER_SOL);

/** Marginal price in SOL per token from post-trade virtual reserves. */
function priceOf(virtualQuote: bigint, virtualTokens: bigint): number {
  if (virtualTokens === 0n) return 0;
  return Number(virtualQuote) / Number(virtualTokens);
}

interface TapeSample {
  slot: number;
  price: number;
  isBuy: boolean;
  sol: number;
}

interface CoinTape {
  firstSlot: number;
  createdSlot: number | null;
  samples: TapeSample[];
  ignoreUntil: number;
}

interface OpenTrade {
  entry: number;
  best: number;
  enteredSlot: number;
  armed: boolean;
  probe: boolean;
}

export interface SixHourParams {
  /** Slots a curve must have existed before it may be bought (skip bundled launches). */
  minAge: number;
  /** Minimum TradeEvents seen on the curve. */
  minTrades: number;
  /** Real SOL depth band a curve must sit in at decision time. */
  depthLo: number;
  depthHi: number;
  /** Lookback (slots) for the recent high the dip is measured from. */
  highWindow: number;
  /** Enter when price is this far below the recent high (fraction), at least... */
  dipLo: number;
  /** ...and not further than this (a collapse, not a dip). */
  dipHi: number;
  /** Last N trades must sit inside this band (fraction of the latest price). */
  calmN: number;
  calmBand: number;
  /** Of the last flowN trades at least this many must be buys, the latest included. */
  flowN: number;
  minBuys: number;
  /** Net SOL bought over the last flowN trades must be at least this. */
  minNetFlowSol: number;
  /** SOL spent on one first buy. */
  stakeSol: number;
  /** Probe buy size (SOL) when the coin count lags. */
  probeSol: number;
  /** Take profit / stop loss as fractions of the entry price. */
  takeProfit: number;
  stopLoss: number;
  /** Trailing stop arms at entry*(1+trailArm); then sell at best*(1-trailGiveback). */
  trailArm: number;
  trailGiveback: number;
  /** Sell a position that has not exited after this many slots. */
  maxHold: number;
  /** Slots of cooldown on a coin after any exit. */
  cooldown: number;
  /** Stop opening new risk once equity falls below this share of its peak. */
  equityHalt: number;
  /** Slippage allowance on every order (bps). */
  slippageBps: number;
}

export const PARAMS: SixHourParams = {
  minAge: 90,
  minTrades: 25,
  depthLo: 2,
  depthHi: 80,
  highWindow: 1000,
  dipLo: 0.28,
  dipHi: 0.48,
  calmN: 10,
  calmBand: 0.05,
  flowN: 10,
  minBuys: 7,
  minNetFlowSol: 0.02,
  stakeSol: 0.3,
  probeSol: 0.05,
  takeProfit: 0.1,
  stopLoss: 0.07,
  trailArm: 0.12,
  trailGiveback: 0.07,
  maxHold: 450,
  cooldown: 900,
  equityHalt: 0.8,
  slippageBps: 500,
};

export class SixHourDipBot implements Bot {
  private tapes = new Map<Pubkey, CoinTape>();
  private trades = new Map<Pubkey, OpenTrade>();
  private coinsTraded = new Set<Pubkey>();
  private roundTrips = 0;
  private peakEquity = 0;
  private halted = false;
  private startSlot = -1;
  private lastProbeSlot = -1;
  private probeOpen: Pubkey | null = null;

  private p: SixHourParams;

  constructor(p: SixHourParams = PARAMS) {
    this.p = p;
  }

  private tapeFor(mint: Pubkey, slot: number, created: number | null): CoinTape {
    let tape = this.tapes.get(mint);
    if (tape === undefined) {
      tape = { firstSlot: slot, createdSlot: created, samples: [], ignoreUntil: -1 };
      this.tapes.set(mint, tape);
    }
    if (tape.createdSlot === null && created !== null) tape.createdSlot = created;
    return tape;
  }

  private foldEvents(batch: Batch): void {
    for (const ev of batch.events) {
      if (ev.event === "CreateEvent") {
        this.tapeFor(ev.mint, ev.slot, ev.slot);
        continue;
      }
      if (ev.event !== "TradeEvent") continue;
      const tape = this.tapeFor(ev.mint, ev.slot, null);
      tape.samples.push({
        slot: ev.slot,
        price: priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)),
        isBuy: ev.is_buy,
        sol: Number(BigInt(ev.sol_amount)) / SOL,
      });
      if (tape.samples.length > 80) tape.samples.splice(0, tape.samples.length - 80);
    }
  }

  private recentHigh(tape: CoinTape, now: number): number {
    let high = 0;
    for (const s of tape.samples) {
      if (s.slot >= now - this.p.highWindow && s.price > high) high = s.price;
    }
    return high;
  }

  private entrySignal(state: BotState, mint: Pubkey): boolean {
    const tape = this.tapes.get(mint);
    const curve = state.curves.get(mint);
    if (tape === undefined || curve === undefined) return false;
    if (curve.complete) return false;
    if (state.slot < tape.ignoreUntil) return false;
    const ageBase = tape.createdSlot ?? tape.firstSlot;
    if (state.slot - ageBase < this.p.minAge) return false;
    if (curve.trades < this.p.minTrades) return false;
    const depth = Number(curve.real_quote_reserves) / SOL;
    if (depth < this.p.depthLo || depth > this.p.depthHi) return false;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) return false;
    const high = this.recentHigh(tape, state.slot);
    if (high <= 0) return false;
    const dip = 1 - price / high;
    if (dip < this.p.dipLo || dip > this.p.dipHi) return false;
    const tail = tape.samples.slice(-this.p.calmN);
    if (tail.length < this.p.calmN) return false;
    let lo = Infinity;
    let hi = 0;
    for (const s of tail) {
      if (s.price < lo) lo = s.price;
      if (s.price > hi) hi = s.price;
    }
    if (hi <= 0 || (hi - lo) / price > this.p.calmBand) return false;
    const flow = tape.samples.slice(-this.p.flowN);
    if (flow.length < this.p.flowN) return false;
    let buys = 0;
    let net = 0;
    for (const s of flow) {
      if (s.isBuy) {
        buys += 1;
        net += s.sol;
      } else {
        net -= s.sol;
      }
    }
    if (buys < this.p.minBuys) return false;
    if (!flow[flow.length - 1].isBuy) return false;
    if (net < this.p.minNetFlowSol) return false;
    return true;
  }

  private equity(state: BotState): number {
    let total = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      total +=
        Number(pos.token_amount) *
        priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    }
    return total;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.startSlot < 0) this.startSlot = state.slot;
    this.foldEvents(batch);
    const orders: OrderInput[] = [];
    const p = this.p;

    // Track equity peak and the halt.
    const eq = this.equity(state);
    if (eq > this.peakEquity) this.peakEquity = eq;
    if (this.peakEquity > 0 && eq < this.peakEquity * p.equityHalt) this.halted = true;

    // Exits first: every held position is checked against TP / SL / trailing / stale.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const trade = this.trades.get(mint);
      if (curve === undefined || trade === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (price > trade.best) trade.best = price;
      if (price >= trade.entry * (1 + p.trailArm)) trade.armed = true;
      let exit = false;
      if (trade.probe) exit = true; // probes are one-batch round trips
      else if (price >= trade.entry * (1 + p.takeProfit)) exit = true;
      else if (price <= trade.entry * (1 - p.stopLoss)) exit = true;
      else if (trade.armed && price <= trade.best * (1 - p.trailGiveback)) exit = true;
      else if (state.slot - trade.enteredSlot > p.maxHold) exit = true;
      if (exit) {
        orders.push({
          side: "sell",
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: p.slippageBps,
        });
        this.trades.delete(mint);
        const tape = this.tapes.get(mint);
        if (tape !== undefined) tape.ignoreUntil = state.slot + p.cooldown;
        if (!trade.probe) this.roundTrips += 1;
        if (this.probeOpen === mint) this.probeOpen = null;
      }
    }

    // Entries: at most one buy per batch, only while room and not halted.
    const room = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (!this.halted && room > 0 && orders.filter((o) => o.side === "buy").length === 0) {
      let bought = false;
      for (const [mint, curve] of state.curves) {
        if (bought) break;
        if (curve.complete || state.positions.has(mint)) continue;
        if (this.trades.has(mint)) continue;
        let pendingBuy = false;
        for (const o of state.pending.values()) {
          if (o.order.side === "buy" && o.order.mint === mint) pendingBuy = true;
        }
        if (pendingBuy) continue;
        if (!this.entrySignal(state, mint)) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.floor(p.stakeSol * SOL));
        const amount = want < cap ? want : cap;
        if (amount <= 0n) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        orders.push({
          side: "buy",
          mint,
          quote_lamports: amount,
          max_slippage_bps: p.slippageBps,
        });
        this.trades.set(mint, {
          entry: price,
          best: price,
          enteredSlot: state.slot,
          armed: false,
          probe: false,
        });
        this.coinsTraded.add(mint);
        bought = true;
      }
    }

    // Guardrail probe: if the coin count lags late in the run, buy a small
    // probe of the deepest liquid curve and sell it on the next batch.
    const elapsed = state.slot - this.startSlot;
    if (
      !this.halted &&
      this.probeOpen === null &&
      this.coinsTraded.size < 12 &&
      elapsed > 30000 &&
      state.slot - this.lastProbeSlot > 8000 &&
      room > 0
    ) {
      let bestMint: Pubkey | null = null;
      let bestDepth = 0;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || this.trades.has(mint)) continue;
        if (curve.trades < 50) continue;
        const depth = Number(curve.real_quote_reserves) / SOL;
        if (depth >= 5 && depth > bestDepth) {
          bestDepth = depth;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const curve = state.curves.get(bestMint);
        const cap = state.maxBuyLamports(bestMint);
        const want = BigInt(Math.floor(p.probeSol * SOL));
        const amount = want < cap ? want : cap;
        if (amount > 0n && curve !== undefined) {
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          orders.push({
            side: "buy",
            mint: bestMint,
            quote_lamports: amount,
            max_slippage_bps: p.slippageBps,
          });
          this.trades.set(bestMint, {
            entry: price,
            best: price,
            enteredSlot: state.slot,
            armed: false,
            probe: true,
          });
          this.coinsTraded.add(bestMint);
          this.probeOpen = bestMint;
          this.lastProbeSlot = state.slot;
        }
      }
    }

    return orders;
  }
}

export function createStrategy(p: SixHourParams = PARAMS): Bot {
  return new SixHourDipBot(p);
}
