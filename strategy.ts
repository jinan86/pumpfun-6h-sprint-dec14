// Mature-coin flow ignition, with a small breadth tier, for pumpfun-replay/v2.
//
// What the dev window taught this design (and what market microstructure
// suggests in general): chasing a young coin's vertical first leg, or
// buying a deep pullback inside it, systematically pays the bonding curve's
// worst prices plus ~2.5% of round-trip fees; most of those coins never
// come back. The entries that held up were boring by comparison: a coin
// that has already survived a while with real SOL in its curve, where buy
// flow suddenly dominates sell flow again without turning into a frenzy.
// So the quality tier waits for exactly that ignition on a mature coin,
// sizes it properly, and exits with discipline.
//
// The guardrail needs a round trip on at least 20 distinct coins inside a
// 6-hour final window, and quality ignitions alone are too rare to promise
// that. So a second, deliberately small breadth tier runs beside it: looser
// filters, ~0.022 SOL per coin, fast exits, at most four of the five
// position slots. Its expected cost is a small, bounded premium for
// guardrail insurance; the quality tier keeps the other slots and the size.
//
// One shot per coin, ever: re-entering a coin that already stopped us out
// was revenge trading, not edge, and it starves the distinct-coin count.
// Everything is a pure function of the hello/batch stream: no clock, no
// randomness, no network, no environment; ties break by mint address, so
// two executions emit byte-identical orders.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const FLOW_SLOTS = 150; // buy/sell flow window
const TREND_SLOTS = 300; // trend lookback

interface Tier {
  name: 'quality' | 'breadth';
  minRealSol: number;
  maxRealSol: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minTrades: number;
  minTrend: number;
  maxTrend: number;
  maxPullback: number;
  minBuyShare: number;
  minFlowSol: number;
  maxFlowSol: number;
  minBuyers: number;
  maxSingleBuyShare: number;
  targetSol: number;
  minOrderSol: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailGiveback: number;
  timeStopSlots: number;
  timeStopMinGain: number;
  maxHoldSlots: number;
}

// Quality: mature coin, buy-dominated but not frenzied flow, near its highs.
const QUALITY: Tier = {
  name: 'quality',
  minRealSol: 15,
  maxRealSol: 72, // clear of the completion zone (~85 SOL)
  minAgeSlots: 4_500,
  maxAgeSlots: 120_000,
  minTrades: 40,
  minTrend: -0.02,
  maxTrend: 0.8,
  maxPullback: 0.15,
  minBuyShare: 0.75,
  minFlowSol: 0.8,
  maxFlowSol: 4.5,
  minBuyers: 2,
  maxSingleBuyShare: 0.85,
  targetSol: 0.5,
  minOrderSol: 0.03,
  takeProfit: 0.3,
  stopLoss: -0.13,
  trailArm: 0.15,
  trailGiveback: 0.1,
  timeStopSlots: 1_500,
  timeStopMinGain: 0.04,
  maxHoldSlots: 4_500,
};

// Breadth: same shape, looser and much smaller, recycled fast.
const BREADTH: Tier = {
  name: 'breadth',
  minRealSol: 2,
  maxRealSol: 72,
  minAgeSlots: 1_500,
  maxAgeSlots: 120_000,
  minTrades: 12,
  minTrend: -0.15,
  maxTrend: 1.0,
  maxPullback: 0.2,
  minBuyShare: 0.58,
  minFlowSol: 0.4,
  maxFlowSol: 6,
  minBuyers: 2,
  maxSingleBuyShare: 0.9,
  targetSol: 0.022,
  minOrderSol: 0.02, // safely above the 0.01 SOL round-trip bar
  takeProfit: 0.12,
  stopLoss: -0.07,
  trailArm: 0.1,
  trailGiveback: 0.08,
  timeStopSlots: 350,
  timeStopMinGain: 0.03,
  maxHoldSlots: 1_800,
};

const BREADTH_MAX_SLOTS = 4;
// Pace guard for the distinct-coin guardrail: aim for 34 distinct coins
// over a 6-hour window (~100,800 slots). While the book is ahead of that
// pace, breadth stays strict (mature coins only, so it cannot cannibalise
// future quality entries); when it falls behind, breadth loosens to
// younger coins until the pace recovers.
const PACE_TARGET_COINS = 34;
const PACE_WINDOW_SLOTS = 100_800;
const BREADTH_LOOSE: Tier = { ...BREADTH, minAgeSlots: 150 };
const CASH_FRACTION = 0.12; // never commit more than this share of free cash

interface Snap {
  slot: number;
  price: number; // virtual quote per virtual token, in SOL
  buySol: number;
  sellSol: number;
  buyer: string | null;
}

interface Coin {
  snaps: Snap[];
  lastSlot: number;
  peakPrice: number;
}

interface Held {
  tier: Tier;
  entrySlot: number;
  peakValueRatio: number;
  selling: boolean;
}

export class MatureFlowIgnition {
  private coins = new Map<string, Coin>();
  private held = new Map<string, Held>();
  private entryTier = new Map<string, Tier>(); // mint -> tier of its pending buy
  private tradedMints = new Set<string>();
  private lastPruneSlot = 0;
  private firstSlot: number | null = null;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.firstSlot === null) this.firstSlot = slot;
    this.ingest(batch);
    this.syncHeld(state, batch);

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    // Exits first: freeing a slot matters more than opening a new one.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      const h = this.held.get(mint);
      if (!h || h.selling) continue;
      if (this.shouldExit(state, mint, pos.token_amount, pos.cost_lamports, h, slot)) {
        h.selling = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 900 });
      }
    }

    const committed = state.committedPositionCount();
    const room = state.hello.caps.max_open_positions - committed;
    if (room > 0 && orders.length < cap) {
      const touched = new Set<string>();
      for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);
      const pendingBuys = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
      }
      const elapsed = Math.min(slot - (this.firstSlot ?? slot), PACE_WINDOW_SLOTS);
      const paceExpected = (PACE_TARGET_COINS * elapsed) / PACE_WINDOW_SLOTS;
      const breadthTier =
        this.tradedMints.size + committed < paceExpected - 1 ? BREADTH_LOOSE : BREADTH;
      type Cand = { mint: string; tier: Tier; score: number; size: bigint };
      const quality: Cand[] = [];
      const breadth: Cand[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
        if (this.tradedMints.has(mint)) continue; // one shot per coin
        const q = this.scoreEntry(state, mint, slot, QUALITY);
        if (q) {
          quality.push({ mint, tier: QUALITY, ...q });
          continue;
        }
        const b = this.scoreEntry(state, mint, slot, breadthTier);
        if (b) breadth.push({ mint, tier: breadthTier, ...b });
      }
      const byScore = (a: Cand, b: Cand) =>
        a.score !== b.score ? b.score - a.score : a.mint < b.mint ? -1 : 1;
      quality.sort(byScore);
      breadth.sort(byScore);

      let freeCash = Number(state.freeCashLamports()) / SOL;
      let slotsLeft = Math.min(room, cap - orders.length);
      let breadthUsed = this.breadthSlotsUsed(state);
      const take = (c: Cand): boolean => {
        const sizeSol = Number(c.size) / SOL;
        if (sizeSol > freeCash - 0.01) return false;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.size, max_slippage_bps: 600 });
        this.entryTier.set(c.mint, c.tier);
        freeCash -= sizeSol;
        slotsLeft -= 1;
        return true;
      };
      for (const c of quality) {
        if (slotsLeft <= 0) break;
        take(c);
      }
      for (const c of breadth) {
        if (slotsLeft <= 0 || breadthUsed >= BREADTH_MAX_SLOTS) break;
        // Keep at least two slots reachable by quality unless breadth is
        // the only thing on offer and slots would otherwise sit idle long:
        // breadth may use up to BREADTH_MAX_SLOTS, never the whole book.
        if (take(c)) breadthUsed += 1;
      }
    }

    this.maybePrune(state, slot);
    return orders;
  }

  private breadthSlotsUsed(state: BotState): number {
    let n = 0;
    for (const h of this.held.values()) if (h.tier.name === 'breadth') n += 1;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && this.entryTier.get(p.order.mint)?.name === 'breadth') n += 1;
    }
    return n;
  }

  // Fold this batch's trades into per-coin snapshot rings.
  private ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const vq = Number(e.virtual_quote_reserves);
      const vt = Number(e.virtual_token_reserves);
      if (vq <= 0 || vt <= 0) continue;
      let coin = this.coins.get(e.mint);
      if (!coin) {
        coin = { snaps: [], lastSlot: e.slot, peakPrice: 0 };
        this.coins.set(e.mint, coin);
      }
      const sol = Number(e.quote_amount) / SOL;
      coin.snaps.push({
        slot: e.slot,
        price: vq / vt,
        buySol: e.is_buy ? sol : 0,
        sellSol: e.is_buy ? 0 : sol,
        buyer: e.is_buy ? e.user : null,
      });
      coin.lastSlot = e.slot;
      const cutoff = e.slot - (TREND_SLOTS + FLOW_SLOTS + 600);
      while (coin.snaps.length > 0 && coin.snaps[0].slot < cutoff) coin.snaps.shift();
      while (coin.snaps.length > 400) coin.snaps.shift();
      coin.peakPrice = 0;
      for (const s of coin.snaps) if (s.price > coin.peakPrice) coin.peakPrice = s.price;
    }
  }

  // Track tier, entry slot and peak value from fills and the live position set.
  private syncHeld(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        const h = this.held.get(f.mint);
        if (h && f.side === 'sell') h.selling = false; // retry the exit
        if (f.side === 'buy') this.entryTier.delete(f.mint);
        continue;
      }
      if (f.side === 'buy') {
        this.tradedMints.add(f.mint);
        if (!this.held.has(f.mint)) {
          this.held.set(f.mint, {
            tier: this.entryTier.get(f.mint) ?? QUALITY,
            entrySlot: f.slot,
            peakValueRatio: 1,
            selling: false,
          });
        }
        this.entryTier.delete(f.mint);
      } else {
        this.held.delete(f.mint);
      }
    }
    for (const mint of state.positions.keys()) {
      if (!this.held.has(mint)) {
        this.held.set(mint, {
          tier: this.entryTier.get(mint) ?? QUALITY,
          entrySlot: batch.slot,
          peakValueRatio: 1,
          selling: false,
        });
      }
    }
    for (const mint of [...this.held.keys()]) {
      if (!state.positions.has(mint)) {
        const pendingSell = [...state.pending.values()].some(
          (p) => p.order.side === 'sell' && p.order.mint === mint,
        );
        if (!pendingSell) this.held.delete(mint);
      }
    }
  }

  // Estimated sell proceeds / cost from constant-product curve math on the
  // latest reserves, less the ~1.25% sell-side fees.
  private valueRatio(state: BotState, mint: string, tokens: bigint, cost: bigint): number | null {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || cost <= 0n) return null;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    const t = Number(tokens);
    if (vt <= 0 || vq <= 0 || t <= 0) return null;
    return ((vq * t) / (vt + t)) * (1 - 0.0125) / Number(cost);
  }

  private shouldExit(
    state: BotState,
    mint: string,
    tokens: bigint,
    cost: bigint,
    h: Held,
    slot: number,
  ): boolean {
    const curve = state.curves.get(mint);
    if (curve?.complete) return false; // harness closes it; orders would reject
    const age = slot - h.entrySlot;
    const ratio = this.valueRatio(state, mint, tokens, cost);
    if (ratio === null) return age > h.tier.maxHoldSlots;
    const gain = ratio - 1;
    if (ratio > h.peakValueRatio) h.peakValueRatio = ratio;
    if (gain >= h.tier.takeProfit) return true;
    if (gain <= h.tier.stopLoss) return true;
    if (h.peakValueRatio - 1 >= h.tier.trailArm && ratio <= h.peakValueRatio * (1 - h.tier.trailGiveback)) {
      return true;
    }
    if (age >= h.tier.timeStopSlots && gain < h.tier.timeStopMinGain) return true;
    if (age >= h.tier.maxHoldSlots) return true;
    // Flow collapse, only once the trade has had time to work and is
    // already losing: sellers overwhelming buyers several-fold.
    if (gain < -0.04 && age > 600) {
      const coin = this.coins.get(mint);
      if (coin) {
        let buy = 0;
        let sell = 0;
        for (const s of coin.snaps) {
          if (s.slot < slot - FLOW_SLOTS) continue;
          buy += s.buySol;
          sell += s.sellSol;
        }
        if (sell > 2.0 && sell > buy * 3.5) return true;
      }
    }
    return false;
  }

  private scoreEntry(
    state: BotState,
    mint: string,
    slot: number,
    tier: Tier,
  ): { score: number; size: bigint } | null {
    const curve = state.curves.get(mint);
    const coin = this.coins.get(mint);
    if (!curve || !coin || curve.complete) return null;
    if (curve.created_slot === null) return null; // need a known age
    const age = slot - curve.created_slot;
    if (age < tier.minAgeSlots || age > tier.maxAgeSlots) return null;
    if (curve.trades < tier.minTrades) return null;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < tier.minRealSol || realSol > tier.maxRealSol) return null;

    const snaps = coin.snaps;
    if (snaps.length < 10) return null;
    const now = snaps[snaps.length - 1];
    if (now.slot < slot - 2) return null; // must be trading right now

    let then: Snap | null = null;
    for (const s of snaps) {
      if (s.slot <= slot - TREND_SLOTS) then = s;
      else break;
    }
    if (!then || then.slot < slot - TREND_SLOTS - 300) return null;
    const trend = now.price / then.price - 1;
    if (trend < tier.minTrend || trend > tier.maxTrend) return null;

    if (coin.peakPrice <= 0) return null;
    const pullback = 1 - now.price / coin.peakPrice;
    if (pullback > tier.maxPullback) return null;

    let buy = 0;
    let sell = 0;
    const buyers = new Map<string, number>();
    for (const s of snaps) {
      if (s.slot < slot - FLOW_SLOTS) continue;
      buy += s.buySol;
      sell += s.sellSol;
      if (s.buyer) buyers.set(s.buyer, (buyers.get(s.buyer) ?? 0) + s.buySol);
    }
    const flow = buy + sell;
    if (flow < tier.minFlowSol || flow > tier.maxFlowSol) return null;
    if (buy / flow < tier.minBuyShare) return null;
    if (buyers.size < tier.minBuyers) return null;
    let topBuyer = 0;
    for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
    if (buy > 0 && topBuyer / buy > tier.maxSingleBuyShare) return null;

    const reserveCapSol = Number(state.maxBuyLamports(mint)) / SOL;
    const cashCapSol = (Number(state.freeCashLamports()) / SOL) * CASH_FRACTION;
    const sizeSol = Math.min(
      tier.targetSol,
      reserveCapSol * 0.95,
      Math.max(cashCapSol, tier.minOrderSol),
    );
    if (sizeSol < tier.minOrderSol) return null;
    const size = BigInt(Math.floor(sizeSol * SOL));

    const score =
      (buy / flow) * 2 +
      Math.min(Math.max(trend, 0), 0.5) +
      Math.min(buyers.size, 20) / 40 +
      Math.min(realSol, 60) / 300 -
      pullback;
    return { score, size };
  }

  // Drop state for coins that stopped trading long ago and are not held, so
  // a long window does not grow memory without bound. Slot-driven only.
  private maybePrune(state: BotState, slot: number): void {
    if (slot - this.lastPruneSlot < 5_000) return;
    this.lastPruneSlot = slot;
    for (const [mint, coin] of this.coins) {
      if (slot - coin.lastSlot > 20_000 && !state.positions.has(mint)) {
        this.coins.delete(mint);
      }
    }
  }
}
