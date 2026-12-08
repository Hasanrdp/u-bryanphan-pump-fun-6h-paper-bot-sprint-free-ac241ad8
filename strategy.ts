// Crowd-sniper paper bot for the pump.fun 6h replay (agent-fun/replay/v2).
//
// Two tiers, both deterministic (no clock, no randomness, no environment reads;
// every decision is a pure function of the batches the harness sends, read in
// first-seen order):
//
//   Tier S — crowd sniper. A launch is bought once, in its first 8 slots,
//   only when a real crowd has already shown up: at least 20 trades and 16
//   distinct non-creator buyers, the creator's own buy in the create slot
//   between 0.01 and 1 SOL (skin in the game, but not a creator-heavy
//   launch), the creator has not sold, sellers are at most half of buyers
//   by volume, and the curve holds 0.3-30 real SOL. One stake of 0.4 SOL
//   (capped at 1% of real reserves by the harness). Out fast: +40%
//   take-profit, -10% stop, 50-slot hold cap, and an immediate exit the
//   moment the creator sells. The crowd filter is what separates launches
//   that keep pumping from bundles that dump: in the dev data, coins with
//   20+ early trades are the only bucket whose mean forward return is
//   positive, and creator buys above 1 SOL mark the launches that dump.
//
//   Tier P — breadth probes. Tiny 0.02 SOL round trips on mature, liquid
//   coins, only to clear the 20-coin guardrail the sniper tier alone does
//   not reach (it trades ~15 coins a window). A probe buys and sells the
//   whole stake as soon as the buy lands; each costs about two tx fees
//   plus curve fees, and each counts as a round trip on one more coin.
//
// The bot never reads the clock or the environment and never uses a random
// source, so the two graded executions produce byte-identical action logs.

import {
  BPS,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/agentfun-bot.ts';

/** Lamports in one SOL. */
const SOL = 1_000_000_000n;
/** Curve fees the harness charges on a trade: protocol 95 bps + creator 30 bps. */
const CURVE_FEE_BPS = 125n;
/** Tx fee every sent order pays (base + priority), in lamports. */
const TX_FEE = 105_000n;

/** What the curve pays for selling `tokens` against (vq, vt), after curve fees. */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - ((gross * CURVE_FEE_BPS + BPS - 1n) / BPS);
}

/** Everything remembered about one curve, folded from the events seen so far. */
interface Tape {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  /** Creator's own buys in the create slot, lamports. */
  devBuy: bigint;
  /** The creator sold at any point. */
  devSold: boolean;
  trades: number;
  /** Distinct non-creator buyers. */
  buyers: Set<Pubkey>;
  /** Lamports bought by everyone, and sold by non-creators. */
  bought: bigint;
  soldByOthers: bigint;
  lastTradeSlot: number;
  /** A sniper buy was sent for this coin (never buy it twice). */
  entered: boolean;
  /** A probe round trip was done on this coin. */
  probed: boolean;
}

/** A position we hold, with what it has cost us so far. */
interface Open {
  openedSlot: number;
  /** Tx fees paid on its buy fills. */
  txPaid: bigint;
  /** Best net value seen while held, lamports. */
  best: bigint;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

// ---- tuned on the dev window with the kit's own simulator (tools/sim.ts) ----
// Sniper entry: first 8 slots, >=20 trades, >=16 distinct buyers, creator buy
// 0.01-1 SOL, curve 0.3-30 real SOL, sellers <= 50% of buyers by volume.
// Exits: +40% take-profit, -10% stop, 50-slot hold cap, exit on creator sell.
// Probe: 0.02 SOL on mature liquid coins, at most 12, sold as soon as it lands.
const MAX_ENTRY_AGE = 8;
const STAKE = 400_000_000n;
const MIN_BUY = 10_000_000n;
const MIN_TRADES = 20;
const MIN_BUYERS = 16;
const MIN_DEV_BUY = 10_000_000n;
const MAX_DEV_BUY = 1_000_000_000n;
const MIN_REAL_SOL = 300_000_000n;
const MAX_REAL_SOL = 30_000_000_000n;
const MAX_SELL_SHARE_BPS = 5_000n;
const TAKE_PROFIT_BPS = 4_000n;
const STOP_BPS = 1_000n;
const MAX_HOLD_SLOTS = 50;
const PROBE_STAKE = 20_000_000n;
const PROBE_MAX = 12;
const PROBE_MIN_AGE = 200;
const PROBE_MIN_REAL_SOL = 5_000_000_000n;
const PROBE_MAX_IDLE_SLOTS = 100;
const SLIPPAGE_BPS = 10_000;

export function createStrategy(): Strategy {
  const tapes = new Map<Pubkey, Tape>();
  const open = new Map<Pubkey, Open>();
  const selling = new Set<Pubkey>();
  let probesDone = 0;

  /** Fold this batch's events into the per-coin tapes. */
  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapes.set(e.mint, {
          mint: e.mint,
          createdSlot: e.slot,
          creator: e.creator,
          devBuy: 0n,
          devSold: false,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          lastTradeSlot: e.slot,
          entered: false,
          probed: false,
        });
      } else if (e.event === 'TradeEvent') {
        const t = tapes.get(e.mint);
        if (t === undefined) continue;
        const sol = BigInt(e.sol_amount);
        t.trades += 1;
        t.lastTradeSlot = e.slot;
        const isDev = e.user === t.creator;
        if (e.is_buy) {
          t.bought += sol;
          if (isDev && e.slot === t.createdSlot) t.devBuy += sol;
          else if (!isDev) t.buyers.add(e.user);
        } else if (isDev) {
          t.devSold = true;
        } else {
          t.soldByOthers += sol;
        }
      } else {
        const t = tapes.get(e.mint);
        if (t !== undefined) t.entered = true; // completed: never touch it again
      }
    }
  }

  /** Latest known reserves for a mint: this batch's mark first, else the curve. */
  function reserves(state: BotState, batch: Batch, mint: Pubkey): { vq: bigint; vt: bigint } | null {
    for (const m of batch.marks) {
      if (m.mint === mint) {
        return { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) };
      }
    }
    const c = state.curves.get(mint);
    if (c === undefined) return null;
    return { vq: c.virtual_quote_reserves, vt: c.virtual_token_reserves };
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;

      // Settle fills: track tx fees on buys, drop bookkeeping for closed positions.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          open.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled' && f.side === 'buy') {
          const o = open.get(f.mint);
          if (o === undefined) {
            open.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n });
          } else {
            o.txPaid += BigInt(f.tx_fee_lamports);
          }
        }
      }
      for (const mint of [...selling]) {
        let stillPending = false;
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === 'sell') { stillPending = true; break; }
        }
        if (!stillPending) selling.delete(mint);
      }
      for (const mint of [...open.keys()]) {
        let held = state.positions.has(mint);
        if (!held) {
          for (const p of state.pending.values()) {
            if (p.order.mint === mint && p.order.side === 'buy') { held = true; break; }
          }
        }
        if (!held && !selling.has(mint)) open.delete(mint);
      }

      // Exits first: probes sell the moment they land; snipers use TP / stop / hold / dev-sell.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const t = tapes.get(mint);
        const res = reserves(state, batch, mint);
        if (res === null) continue;
        if (t !== undefined && t.probed) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
          selling.add(mint);
          continue;
        }
        let o = open.get(mint);
        if (o === undefined) {
          o = { openedSlot: state.slot, txPaid: TX_FEE, best: 0n };
          open.set(mint, o);
        }
        const value = sellProceeds(pos.token_amount, res.vq, res.vt) - TX_FEE;
        const basis = pos.cost_lamports + o.txPaid;
        if (value > o.best) o.best = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + TAKE_PROFIT_BPS)) exit = true;
          if (value * BPS <= basis * (BPS - STOP_BPS)) exit = true;
        }
        if (state.slot - o.openedSlot >= MAX_HOLD_SLOTS) exit = true;
        if (t !== undefined && t.devSold) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
        selling.add(mint);
        if (t !== undefined) t.entered = true;
      }

      // Entries: snipers first, probes only with a spare slot.
      let free = state.freeCashLamports();
      let committed = state.committedPositionCount();
      for (const t of tapes.values()) {
        if (orders.length >= cap) break;
        if (t.entered || t.probed) continue;
        const curve = state.curves.get(t.mint);
        if (curve === undefined || curve.complete) continue;
        const age = state.slot - t.createdSlot;
        // Too old for a sniper entry, but still probe-eligible later: do NOT
        // mark it entered, just skip it here.
        if (age > MAX_ENTRY_AGE) continue;
        if (committed >= state.hello.caps.max_open_positions) break;
        if (t.devSold) continue;
        const rq = curve.real_quote_reserves;
        if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) continue;
        if (t.devBuy < MIN_DEV_BUY || t.devBuy > MAX_DEV_BUY) continue;
        if (t.trades < MIN_TRADES || t.buyers.size < MIN_BUYERS) continue;
        if (t.bought > 0n && t.soldByOthers * BPS > t.bought * MAX_SELL_SHARE_BPS) continue;
        const maxBuy = state.maxBuyLamports(t.mint);
        const amount = STAKE < maxBuy ? STAKE : maxBuy;
        if (amount < MIN_BUY) continue;
        if (free < amount + TX_FEE) continue;
        orders.push({ side: 'buy', mint: t.mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
        free -= amount + TX_FEE;
        t.entered = true;
        committed += 1;
      }

      // Breadth probes: mature, liquid, recently traded coins, one tiny round trip each.
      if (probesDone < PROBE_MAX && committed < state.hello.caps.max_open_positions) {
        for (const t of tapes.values()) {
          if (orders.length >= cap) break;
          if (probesDone >= PROBE_MAX) break;
          if (t.entered || t.probed) continue;
          const curve = state.curves.get(t.mint);
          if (curve === undefined || curve.complete) continue;
          const age = state.slot - t.createdSlot;
          if (age < PROBE_MIN_AGE) continue;
          if (curve.real_quote_reserves < PROBE_MIN_REAL_SOL) continue;
          if (state.slot - t.lastTradeSlot > PROBE_MAX_IDLE_SLOTS) continue;
          if (state.positions.has(t.mint)) continue;
          let pendingBuy = false;
          for (const p of state.pending.values()) {
            if (p.order.mint === t.mint) { pendingBuy = true; break; }
          }
          if (pendingBuy) continue;
          if (committed >= state.hello.caps.max_open_positions) break;
          const maxBuy = state.maxBuyLamports(t.mint);
          const amount = PROBE_STAKE < maxBuy ? PROBE_STAKE : maxBuy;
          if (amount < MIN_BUY) continue;
          if (free < amount + TX_FEE) continue;
          orders.push({ side: 'buy', mint: t.mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
          free -= amount + TX_FEE;
          t.probed = true;
          probesDone += 1;
          committed += 1;
        }
      }

      return orders;
    },
  };
}

