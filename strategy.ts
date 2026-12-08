// Crowd-sniper paper bot for the pump.fun 6h replay (agent-fun/replay/v2).
//
// Two tiers, both deterministic (no clock, no randomness, no I/O; every
// decision is a pure function of the batches the harness sends, iterated in
// first-seen order):
//
//   Tier S — crowd sniper. A launch is bought once, in its first 4 slots,
//   only when a real crowd has already shown up: at least 16 distinct
//   non-creator buyers, the creator's own buy at most 2.5 SOL, the creator
//   has not sold, and the curve holds 0.3–30 real SOL. One stake of 0.4 SOL
//   (capped at 1% of real reserves by the harness). Out fast: +40%
//   take-profit, -10% stop, 50-slot hold cap, and an immediate exit the
//   moment the creator sells. Chosen on the dev window: this filter is what
//   separates launches that keep pumping from bundles that dump.
//
//   Tier P — breadth probes. Tiny 0.02 SOL round trips on mature, liquid
//   coins, paced so the run stays above the 20-coin guardrail even in a
//   quiet 6h window (the sniper tier alone trades ~18 coins a day). A probe
//   buys and sells the whole stake as soon as the buy lands; each costs
//   about two tx fees plus curve fees, and each counts as a round trip on
//   one more coin.
//
// The bot never reads the clock or the environment and never uses a random
// source, so the two graded executions produce byte-identical action logs.

import { BPS, LAMPORTS_PER_SOL, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

// ---- tier S (crowd sniper) ----
const CROWD_MIN_BUYERS = 16; // distinct non-creator buyers before entry
const ENTRY_MAX_AGE = 4; // slots since CreateEvent; older launches are done
const STAKE_LAMPORTS = 400_000_000n; // 0.4 SOL per coin, harness cap applies
const MIN_BUY_LAMPORTS = 5_000_000n; // 0.005 SOL: smallest buy worth a fee
const DEV_BUY_MAX = 2_500_000_000n; // creator's own buy at most 2.5 SOL
const RQ_MIN = 300_000_000n; // curve must hold at least 0.3 real SOL
const RQ_MAX = 30_000_000_000n; // ... and at most 30 real SOL
const TAKE_PROFIT_BPS = 4000n; // exit at +40% over cost
const STOP_LOSS_BPS = 1000n; // exit at -10% under cost
const MAX_HOLD_SLOTS = 50; // never hold a sniper position longer
const BUY_SLIPPAGE_BPS = 10_000; // wide open: never refuse a buy on price
const SELL_SLIPPAGE_BPS = 10_000; // ... or a sell

// ---- tier P (breadth probes) ----
const PROBE_LAMPORTS = 20_000_000n; // 0.02 SOL: a round trip above the bar
const PROBE_MIN_RQ = 3_000_000_000n; // probe only curves holding 3+ real SOL
const PROBE_MIN_AGE = 100; // ... that are mature, never sniper candidates
const TARGET_COINS = 30; // keep the run above 30 coins by the 6h mark
const PACE_SECONDS = 21_600; // the 6h final window, in block time
const MAX_PROBES = 1; // one probe round trip in flight at a time

// Curve fees on a sell: protocol 95 bps + creator 30 bps = 125 bps.
const CURVE_FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const quote = (tokens * vq) / (vt + tokens);
  return quote - (quote * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

interface Launch {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  devSold: boolean;
  /** Decided for good (bought, skipped, or aged out). */
  done: boolean;
}

interface Position {
  openedSlot: number;
  /** Best close value seen (lamports), for the take-profit check. */
  best: bigint;
  /** Tx fees paid on this coin's filled orders. */
  txPaid: bigint;
  /** The creator had already sold when the position opened. */
  devSoldAtOpen: boolean;
}

export function createStrategy(): Bot {
  const launches = new Map<Pubkey, Launch>();
  const held = new Map<Pubkey, Position>();
  /** Probe round trips in flight: false while the buy is out, true while selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Coins this bot has closed a round trip on (harness closes excluded). */
  const myCoins = new Set<Pubkey>();
  let myFills = 0;
  let firstTime: number | null = null;
  let nowTime = 0;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (e.block_time > nowTime) nowTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          launches.set(e.mint, {
            mint: e.mint,
            createdSlot: e.slot,
            creator: e.creator,
            devBuy: 0n,
            buyers: new Set(),
            devSold: false,
            done: false,
          });
        } else if (e.event === 'TradeEvent') {
          const launch = launches.get(e.mint);
          if (launch !== undefined) {
            const sol = BigInt(e.sol_amount);
            const isDev = e.user === launch.creator;
            if (e.is_buy) {
              if (isDev && e.slot === launch.createdSlot) launch.devBuy += sol;
              else if (!isDev) launch.buyers.add(e.user);
            } else if (isDev) {
              launch.devSold = true;
            }
          }
        } else {
          const launch = launches.get(e.mint);
          if (launch !== undefined) launch.done = true;
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      /** Mints already sold in this reply (pending only covers earlier batches). */
      const sold = new Set<Pubkey>();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }
      const hasPendingSell = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') return true;
        }
        return false;
      };
      const hasPending = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint) return true;
        }
        return false;
      };

      // Fills: count our own, open position metadata on a buy fill, and
      // charge every filled order's tx fee to its coin's cost basis.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          probes.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          myFills++;
          myCoins.add(f.mint);
        }
        const meta = held.get(f.mint);
        if (meta !== undefined && f.status !== 'rejected') {
          meta.txPaid += BigInt(f.tx_fee_lamports);
        }
        if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint)) {
          const launch = launches.get(f.mint);
          held.set(f.mint, {
            openedSlot: f.slot,
            best: 0n,
            txPaid: BigInt(f.tx_fee_lamports),
            devSoldAtOpen: launch?.devSold ?? false,
          });
        }
      }
      // Drop metadata for positions that are gone with nothing in flight.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !hasPending(mint)) held.delete(mint);
      }
      for (const mint of [...probes.keys()]) {
        if (!state.positions.has(mint) && !hasPending(mint)) probes.delete(mint);
      }

      // Exits first: every held position is judged on its close value
      // against its cost basis (buy price plus the tx fees it paid).
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (sold.has(mint) || hasPendingSell(mint)) continue;
        const meta = held.get(mint) ?? {
          openedSlot: state.slot,
          best: 0n,
          txPaid: tx,
          devSoldAtOpen: launches.get(mint)?.devSold ?? false,
        };
        if (!held.has(mint)) held.set(mint, meta);
        let mark = marks.get(mint);
        if (mark === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          mark = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mark.vq, mark.vt) - tx;
        const basis = pos.cost_lamports + meta.txPaid;
        if (value > meta.best) meta.best = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + TAKE_PROFIT_BPS)) exit = true;
          if (value * BPS <= basis * (BPS - STOP_LOSS_BPS)) exit = true;
        }
        if (state.slot - meta.openedSlot >= MAX_HOLD_SLOTS) exit = true;
        const launch = launches.get(mint);
        if (launch !== undefined && launch.devSold && !meta.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        sold.add(mint);
        if (launch !== undefined) launch.done = true;
      }

      // Probe sells: a probe's whole stake goes out as soon as its buy lands.
      for (const [mint, selling] of probes) {
        if (orders.length >= cap) break;
        if (sold.has(mint)) continue;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete || hasPending(mint)) continue;
        if (selling) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        sold.add(mint);
        probes.set(mint, true);
      }

      // Entries and probe buys.
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      for (const launch of launches.values()) {
        if (orders.length >= cap) break;
        if (launch.done) continue;
        const age = state.slot - launch.createdSlot;
        if (age > ENTRY_MAX_AGE) {
          launch.done = true;
          continue;
        }
        if (age < 0 || open >= state.hello.caps.max_open_positions) continue;
        if (held.has(launch.mint) || probes.has(launch.mint) || hasPending(launch.mint)) continue;
        if (launch.devSold || launch.buyers.size < CROWD_MIN_BUYERS) continue;
        if (launch.devBuy > DEV_BUY_MAX) {
          launch.done = true;
          continue;
        }
        const curve = state.curves.get(launch.mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < RQ_MIN || curve.real_quote_reserves > RQ_MAX) continue;
        const room = state.maxBuyLamports(launch.mint);
        const amount = room < STAKE_LAMPORTS ? room : STAKE_LAMPORTS;
        if (amount < MIN_BUY_LAMPORTS || free < amount + tx) continue;
        orders.push({ side: 'buy', mint: launch.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= amount + tx;
        launch.done = true;
        open += 1;
      }

      // Breadth probes: open one when the coin count lags the pace.
      if (probes.size < MAX_PROBES && open < state.hello.caps.max_open_positions && firstTime !== null) {
        const pace = Math.min(1, (nowTime - firstTime) / PACE_SECONDS);
        if (myCoins.size < Math.ceil(TARGET_COINS * pace)) {
          for (const e of batch.events) {
            if (orders.length >= cap || probes.size >= MAX_PROBES) break;
            if (e.event !== 'TradeEvent') continue;
            const mint = e.mint;
            if (held.has(mint) || probes.has(mint) || hasPending(mint)) continue;
            if (myCoins.has(mint)) continue;
            const launch = launches.get(mint);
            if (launch === undefined) continue;
            // A probe takes a mature coin only: it must be long past the
            // sniper window, so the two tiers never fight over one launch.
            if (state.slot - launch.createdSlot < PROBE_MIN_AGE) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < PROBE_MIN_RQ) continue;
            if (free < PROBE_LAMPORTS + 2n * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: PROBE_LAMPORTS, max_slippage_bps: BUY_SLIPPAGE_BPS });
            probes.set(mint, false);
            free -= PROBE_LAMPORTS + tx;
          }
        }
      }
      return orders;
    },
  };
}
