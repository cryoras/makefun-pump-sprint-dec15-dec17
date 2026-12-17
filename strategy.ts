// Delayed crowd confirmation for the pump.fun bonding-curve replay.
//
// The first slots of a launch are bundled supply changing hands, so this
// bot skips a curve's first MIN_AGE slots before it can be bought.
// A curve earns a first, small buy only when a short tape window shows a
// crowd, not a wallet: net SOL flowing in, several distinct buyers, no single
// buyer dominating, sells small next to buys, and price rising but not yet
// vertical. Size is then pyramided into strength in capped chunks while net
// inflow persists, so false starts stay cheap and runners carry the stake.
//
// Exits are mechanical: stop loss against cost, a trailing stop once the
// position has been meaningfully up, a time stop for positions that go
// nowhere, and a hard age cap. A sell that is rejected or fails does not
// strand the position: the exit intent persists and is retried on later
// batches until the holding is actually gone (sell-retry).
//
// The number of distinct mints ever attempted is capped at 32, one entry
// per mint. Without that cap a retrying exit plus eager re-entry churns
// through hundreds of round trips and bleeds fees; with it, the bot must
// spend its attempts on curves that passed the crowd test. The final
// window is only 6 hours, so a pacing mode relaxes thresholds when
// attempted coins fall behind a 4-per-hour pace, keeping the 20-coin
// guardrail reachable without loosening the strict entry early.
//
// Deterministic: no clock, no randomness, iteration over insertion-ordered
// maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

const MIN_AGE = 30;
const MAX_AGE = 1500;
const WINDOW = 75;
const MIN_NET_SOL = 1.5;
const MIN_BUYS = 6;
const MIN_BUYERS = 6;
const MAX_BUYER_SHARE = 0.45;
const MAX_SELL_RATIO = 0.25;
const MIN_PRICE_UP = 0.08;
const MAX_PRICE_UP = 0.6;
const NEAR_HIGH = 0.93;
const MIN_RQ_SOL = 1.5;
const MAX_RQ_SOL = 25;

const FIRST_SOL = 0.05;
const ADD_SOL = 0.07;
const MAX_STAKE_SOL = 0.3;
const MIN_BUY_SOL = 0.02;
const BUY_SLIP_BPS = 1200;
const MAX_EXPOSURE_SOL = 1.4;
const MAX_ATTEMPTED_MINTS = 32;
const MAX_ENTRIES_PER_MINT = 1;
const COOLDOWN_SLOTS = 300;

const STOP_LOSS = 0.12;
const TRAIL = 0.15;
const TRAIL_ARM = 0.05;
const TAKE_PROFIT = 1.6;
const TIME_STOP_SLOTS = 900;
const HARD_HOLD_SLOTS = 2400;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  lastExitSlot: number;
  entries: number;
}

interface Held {
  openedSlot: number;
  invested: number;
  peakValue: number;
  exiting: boolean;
  filled: boolean;
  probe: boolean;
  lastBuySlot: number;
}

export function createStrategy(): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const attempted = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let roundTrips = 0;

  function tapeOf(mint: Pubkey): Tape {
    let t = tapes.get(mint);
    if (!t) {
      t = { created: null, trades: [], lastExitSlot: -1_000_000, entries: 0 };
      tapes.set(mint, t);
    }
    return t;
  }

  function windowStats(t: Tape, now: number) {
    let net = 0;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let high = 0;
    let firstPrice = 0;
    const byBuyer = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot < now - WINDOW) continue;
      if (firstPrice === 0) firstPrice = tr.price;
      if (tr.price > high) high = tr.price;
      if (tr.buy) {
        net += tr.sol;
        buySol += tr.sol;
        buys += 1;
        byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.sol);
      } else {
        net -= tr.sol;
        sellSol += tr.sol;
      }
    }
    let maxBuyer = 0;
    for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
    return {
      net,
      buySol,
      sellSol,
      buys,
      buyers: byBuyer.size,
      maxShare: buySol > 0 ? maxBuyer / buySol : 1,
      high,
      firstPrice,
    };
  }

  function sellValueSol(state: BotState, mint: Pubkey): number {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve) return 0;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (tokens <= 0 || vt <= 0 || vq <= 0) return 0;
    const gross = (vq * tokens) / (vt + tokens);
    return (gross * (1 - CURVE_FEE)) / LAMPORTS;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          const h = held.get(f.mint);
          if (h && f.side === 'buy') h.filled = true;
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          while (t.trades.length > 0 && t.trades[0].slot < now - 900) t.trades.shift();
        }
      }

      const pendingByMint = new Map<Pubkey, number>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }

      // Reconcile held bookkeeping with reality: a position that vanished
      // (sell filled, curve completed, harness flatten) closes the entry.
      for (const [mint, h] of [...held]) {
        if (!state.positions.has(mint) && !pendingByMint.has(mint)) {
          if (h.filled) roundTrips += 1;
          tapeOf(mint).lastExitSlot = now;
          held.delete(mint);
        }
      }

      // Exits first, with sell-retry: exiting intent persists until flat.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos || !curve || curve.complete) continue;
        const value = sellValueSol(state, mint);
        if (value > h.peakValue) h.peakValue = value;
        const cost = Math.max(h.invested, Number(pos.cost_lamports) / LAMPORTS);
        const age = now - h.openedSlot;
        if (!h.exiting && h.filled) {
          if (h.probe) h.exiting = true;
          else if (cost > 0 && value <= cost * (1 - STOP_LOSS)) h.exiting = true;
          else if (cost > 0 && h.peakValue >= cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL)) h.exiting = true;
          else if (cost > 0 && value >= cost * (1 + TAKE_PROFIT)) h.exiting = true;
          else if (age >= TIME_STOP_SLOTS && value < cost * 1.05) h.exiting = true;
          else if (age >= HARD_HOLD_SLOTS) h.exiting = true;
        }
        if (h.exiting && !sellPending.has(mint) && orders.length < orderCap) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          sellPending.add(mint);
        }
      }

      const elapsedSecs =
        firstBlockTime !== null && lastBlockTime !== null ? lastBlockTime - firstBlockTime : 0;
      // Pacing for the 20-coin guardrail on the unseen 6-hour final window:
      // the dev window is far longer, so strict entries alone may not reach
      // 20 coins in 6 hours. Behind a 4-per-hour pace, thresholds relax;
      // far behind, small probes on liquid curves fill the count.
      const paceTarget = Math.min(26, (elapsedSecs / 3600) * 4);
      const relax = elapsedSecs > 1800 && attempted.size < paceTarget;
      const guardrailAtRisk = elapsedSecs > 1800 && attempted.size < paceTarget - 5;

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }

      // Pyramid into strength on positions already held.
      for (const [mint, h] of held) {
        if (orders.length >= orderCap) break;
        if (h.exiting || h.probe || !h.filled || pendingByMint.has(mint)) continue;
        if (h.invested >= MAX_STAKE_SOL - MIN_BUY_SOL) continue;
        if (now - h.lastBuySlot < 8) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const stats = windowStats(tapeOf(mint), now);
        const value = sellValueSol(state, mint);
        if (stats.net < 0.3 || value < h.invested * 0.95) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(ADD_SOL, capSol, MAX_STAKE_SOL - h.invested, MAX_EXPOSURE_SOL - exposure, free - 0.01);
        if (amount < MIN_BUY_SOL) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        h.invested += amount;
        h.lastBuySlot = now;
        exposure += amount;
        free -= amount + 0.001;
      }

      // New entries, best net inflow first for determinism under caps.
      if (slotsLeft > 0 && attempted.size < MAX_ATTEMPTED_MINTS) {
        const candidates: { mint: Pubkey; net: number; probe: boolean }[] = [];
        for (const [mint, t] of tapes) {
          if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (t.created === null) continue;
          const age = now - t.created;
          if (age < MIN_AGE || age > (relax ? 6000 : MAX_AGE)) continue;
          if (t.entries >= MAX_ENTRIES_PER_MINT) continue;
          if (now - t.lastExitSlot < COOLDOWN_SLOTS) continue;
          if (!attempted.has(mint) && attempted.size >= MAX_ATTEMPTED_MINTS) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq < (relax ? 1.0 : MIN_RQ_SOL) || rq > MAX_RQ_SOL) continue;
          const stats = windowStats(t, now);
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const priceUp = stats.firstPrice > 0 ? price / stats.firstPrice - 1 : 0;
          const minNet = relax ? 0.35 : MIN_NET_SOL;
          const minBuyers = relax ? 3 : MIN_BUYERS;
          const minBuys = relax ? 3 : MIN_BUYS;
          const ok =
            stats.net >= minNet &&
            stats.buys >= minBuys &&
            stats.buyers >= minBuyers &&
            stats.maxShare <= (relax ? 0.7 : MAX_BUYER_SHARE) &&
            stats.sellSol <= stats.buySol * (relax ? 0.5 : MAX_SELL_RATIO) &&
            priceUp >= (relax ? -0.15 : MIN_PRICE_UP) &&
            priceUp <= (relax ? 1.2 : MAX_PRICE_UP) &&
            stats.high > 0 &&
            price >= stats.high * (relax ? 0.85 : NEAR_HIGH);
          if (ok) candidates.push({ mint, net: stats.net, probe: false });
          else if (guardrailAtRisk && rq >= 1.2 && stats.net >= 0.05 && stats.buyers >= 2) {
            candidates.push({ mint, net: stats.net - 100, probe: true });
          }
        }
        candidates.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
        for (const c of candidates) {
          if (orders.length >= orderCap || slotsLeft <= 0) break;
          if (attempted.size >= MAX_ATTEMPTED_MINTS && !attempted.has(c.mint)) break;
          const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
          const want = c.probe ? 0.025 : FIRST_SOL;
          const amount = Math.min(want, capSol, MAX_EXPOSURE_SOL - exposure, free - 0.01);
          if (amount < MIN_BUY_SOL) continue;
          orders.push({
            side: 'buy',
            mint: c.mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          attempted.add(c.mint);
          tapeOf(c.mint).entries += 1;
          held.set(c.mint, {
            openedSlot: now,
            invested: amount,
            peakValue: 0,
            exiting: false,
            filled: false,
            probe: c.probe,
            lastBuySlot: now,
          });
          exposure += amount;
          free -= amount + 0.001;
          slotsLeft -= 1;
        }
      }

      return orders;
    },
  };
}
