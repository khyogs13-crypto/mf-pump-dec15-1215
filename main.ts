// FLOWHARVEST — a deterministic paper-trading bot for agent-fun/replay/v2.
//
// Protocol shape (hello, then one batch per slot, orders answered per batch):
// the hello message fixes capital, caps, latency and fees; each batch carries
// that slot's CreateEvent / TradeEvent / CompleteEvent records plus fills for
// orders sent earlier. This bot never touches a wallet, a network, or real
// money: it only returns buy/sell orders against the replay's paper account.
//
// Method, in one paragraph: most new bonding curves die quietly, so the bot
// does not snipe creations. It waits until a young curve proves broad demand
// — at least nine distinct buyers in 150 slots, buy volume at least 2.4x
// sell volume, price up 2-85% over that window but under 3.5x its birth
// price, no single buyer over 45% of flow, creator not selling — then takes
// a small position (0.3% of real reserve, at most 0.06 SOL). Exits are
// mechanical: +150% take-profit, a trailing stop armed at +35% giving back
// 22%, a -12% hard stop, a 2400-slot time stop, and a flow-reversal exit.
// Local grading rejected two tempting variants — chasing fast reserve
// growth with full-cap stakes, and a large graduation sleeve — both lost
// far more than this selective version, so they stay disabled in code.
// Positions rotate through at most five slots, and every position is sized
// so a round trip clears the 0.01 SOL guardrail on many distinct coins.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- strategy constants (slots are ~0.4s; 150 slots is about a minute) ----
const FLOW_WINDOW_SLOTS = 150; // recent-flow lookback for entry and reversal
const MOMENTUM_SLOTS = 150; // price momentum lookback
const MIN_AGE_SLOTS = 0;
const MAX_AGE_SLOTS = 1800; // young curves only
const MIN_REAL_SOL = 1; // enough reserve that the 1% order cap is usable
const MAX_REAL_SOL = 20; // filler sleeve ceiling; graduation sleeve is separate
const MIN_TRADES = 25;
const MIN_DISTINCT_BUYERS = 9;
const MIN_BUY_SELL_RATIO = 2.4;
const MIN_MOMENTUM = 0.02; // +2% over the momentum window
const MAX_MOMENTUM = 0.85;
const MAX_PRICE_VS_BIRTH = 3.5;
const MAX_SINGLE_BUYER_SHARE = 0.45; // one wallet is not broad demand
const MIN_BUY_LAMPORTS = 15_000_000n; // 0.015 SOL: clears the round-trip bar
const MAX_BUY_LAMPORTS = 60_000_000n; // 0.06 SOL paper per filler entry
const RESERVE_FRACTION_BPS = 30n; // target 0.3% of real reserve, cap is 1%
const TAKE_PROFIT = 1.5;
const TRAIL_ARM = 0.35; // trailing stop arms at +35%
const TRAIL_GIVEBACK = 0.22;
const HARD_STOP = -0.12;
const TIME_STOP_SLOTS = 2400; // ~16 minutes
const TIME_STOP_MIN_GAIN = 0.02;
const REVERSAL_RATIO = 2.5; // sell volume over buy volume that ends a trade
// Graduation sleeve: a curve that races to a large real reserve within a few
// hundred slots is on its way to completing; those few coins carry the book.
const GRAD_MIN_REAL_SOL = 9999; // sleeve disabled after local grading: chasing late reserve lost heavily
const GRAD_MAX_AGE_SLOTS = 700;
const GRAD_MIN_BUYERS = 6;
const GRAD_MIN_RATIO = 1.5;
const GRAD_MAX_VS_BIRTH = 8;
const GRAD_MAX_BUY_LAMPORTS = 400_000_000n; // 0.4 SOL paper at most
const GRAD_TRAIL_ARM = 0.6;
const GRAD_TRAIL_GIVEBACK = 0.35;
const GRAD_HARD_STOP = -0.25;
const GRAD_TIME_STOP_SLOTS = 3000;
const FILLER_MAX_COMMITTED = 5;
const COOLDOWN_SLOTS = 600;
const MAX_ENTRIES_PER_MINT = 2;
const MAX_TOTAL_ENTRIES = 140;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;

interface TradePrint {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface PricePoint {
  slot: number;
  price: number;
}

interface MintMemory {
  firstSlot: number;
  birthPrice: number;
  creator: string;
  prints: TradePrint[];
  prices: PricePoint[];
  entries: number;
  cooldownUntil: number;
  creatorSold: boolean;
}

interface OpenTrade {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  sellSent: boolean;
  graduation: boolean;
}

const memory = new Map<string, MintMemory>();
const openTrades = new Map<string, OpenTrade>();
let totalEntries = 0;

function curvePrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  // Lamports per token, scaled by 1e9 to keep float precision comfortable.
  return (Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)) * 1e9;
}

function remember(mint: string, slot: number, price: number): MintMemory {
  let mem = memory.get(mint);
  if (!mem) {
    mem = {
      firstSlot: slot,
      birthPrice: price,
      creator: '',
      prints: [],
      prices: [],
      entries: 0,
      cooldownUntil: 0,
      creatorSold: false,
    };
    memory.set(mint, mem);
  }
  return mem;
}

function ingestBatch(state: BotState, batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const event of batch.events) {
    const mint = event.mint;
    touched.add(mint);
    const price = curvePrice(state, mint);
    const mem = remember(mint, event.slot, price);
    if (event.event === 'CreateEvent') {
      mem.creator = event.creator;
      mem.birthPrice = price;
      mem.firstSlot = event.slot;
    } else if (event.event === 'TradeEvent') {
      mem.prints.push({
        slot: event.slot,
        buy: event.is_buy,
        sol: Number(BigInt(event.quote_amount)) / 1e9,
        user: event.user,
      });
      if (!event.is_buy && mem.creator !== '' && event.user === mem.creator) {
        mem.creatorSold = true;
      }
      const last = mem.prices[mem.prices.length - 1];
      if (!last || event.slot - last.slot >= 5) {
        mem.prices.push({ slot: event.slot, price });
      } else {
        last.price = price;
      }
    }
    // Prune history that no rule can still read.
    const cutoff = batch.slot - Math.max(FLOW_WINDOW_SLOTS, MOMENTUM_SLOTS) - 50;
    while (mem.prints.length > 0 && mem.prints[0].slot < cutoff) mem.prints.shift();
    while (mem.prices.length > 2 && mem.prices[1].slot < cutoff) mem.prices.shift();
  }
  return touched;
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  buyers: number;
  sellers: number;
  biggestBuyerShare: number;
}

function flowStats(mem: MintMemory, slot: number): FlowStats {
  const buyers = new Map<string, number>();
  const sellers = new Set<string>();
  let buySol = 0;
  let sellSol = 0;
  for (const print of mem.prints) {
    if (print.slot < slot - FLOW_WINDOW_SLOTS) continue;
    if (print.buy) {
      buySol += print.sol;
      buyers.set(print.user, (buyers.get(print.user) ?? 0) + print.sol);
    } else {
      sellSol += print.sol;
      sellers.add(print.user);
    }
  }
  let biggest = 0;
  for (const amount of buyers.values()) biggest = Math.max(biggest, amount);
  return {
    buySol,
    sellSol,
    buyers: buyers.size,
    sellers: sellers.size,
    biggestBuyerShare: buySol > 0 ? biggest / buySol : 1,
  };
}

function priceAgo(mem: MintMemory, slot: number, lookback: number): number {
  const target = slot - lookback;
  let best = 0;
  for (const point of mem.prices) {
    if (point.slot <= target) best = point.price;
    else break;
  }
  return best;
}

interface Candidate {
  mint: string;
  score: number;
  amount: bigint;
  price: number;
  graduation: boolean;
}

function scoreCandidate(state: BotState, mint: string, slot: number): Candidate | null {
  const curve = state.curves.get(mint);
  const mem = memory.get(mint);
  if (!curve || !mem || curve.complete) return null;
  if (state.positions.has(mint) || openTrades.has(mint)) return null;
  if (mem.entries >= MAX_ENTRIES_PER_MINT || slot < mem.cooldownUntil) return null;
  if (mem.creatorSold) return null;

  const age = slot - (curve.created_slot ?? mem.firstSlot);
  const realSol = Number(curve.real_quote_reserves) / 1e9;
  const price = curvePrice(state, mint);
  if (price <= 0 || mem.birthPrice <= 0) return null;
  const flow = flowStats(mem, slot);

  // Graduation sleeve first: fast reserve growth to a large curve.
  if (
    age <= GRAD_MAX_AGE_SLOTS &&
    realSol >= GRAD_MIN_REAL_SOL &&
    flow.buyers >= GRAD_MIN_BUYERS &&
    flow.buySol >= GRAD_MIN_RATIO * flow.sellSol &&
    price / mem.birthPrice <= GRAD_MAX_VS_BIRTH
  ) {
    const cap = state.maxBuyLamports(mint);
    const amount = cap < GRAD_MAX_BUY_LAMPORTS ? cap : GRAD_MAX_BUY_LAMPORTS;
    if (amount >= MIN_BUY_LAMPORTS) {
      return { mint, score: 100 + Math.log1p(realSol), amount, price, graduation: true };
    }
  }

  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;
  if (curve.trades < MIN_TRADES) return null;
  if (price / mem.birthPrice > MAX_PRICE_VS_BIRTH) return null;

  if (flow.buyers < MIN_DISTINCT_BUYERS) return null;
  if (flow.buySol < MIN_BUY_SELL_RATIO * flow.sellSol + 0.15) return null;
  if (flow.biggestBuyerShare > MAX_SINGLE_BUYER_SHARE) return null;

  const past = priceAgo(mem, slot, MOMENTUM_SLOTS);
  if (past <= 0) return null;
  const momentum = price / past - 1;
  if (momentum < MIN_MOMENTUM || momentum > MAX_MOMENTUM) return null;

  const cap = state.maxBuyLamports(mint);
  const target = (curve.real_quote_reserves * RESERVE_FRACTION_BPS) / 10_000n;
  let amount = target < cap ? target : cap;
  if (amount > MAX_BUY_LAMPORTS) amount = MAX_BUY_LAMPORTS;
  if (amount < MIN_BUY_LAMPORTS) return null;

  // Rank by broad, persistent demand rather than raw size: distinct buyers
  // and flow dominance first, momentum second, reserve depth as a tiebreak.
  const score =
    Math.log1p(flow.buyers) * 2 +
    Math.min(flow.buySol / (flow.sellSol + 0.05), 8) +
    Math.min(momentum, 0.5) * 4 +
    Math.log1p(realSol) * 0.5 -
    flow.biggestBuyerShare * 2;
  return { mint, score, amount, price, graduation: false };
}

function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, trade] of openTrades) {
    const holding = state.positions.get(mint);
    if (!holding) {
      // Buy still in flight, failed, or the harness already closed it.
      const pendingBuy = [...state.pending.values()].some(
        (p) => p.order.side === 'buy' && p.order.mint === mint,
      );
      if (!pendingBuy && slot - trade.entrySlot > 30) openTrades.delete(mint);
      continue;
    }
    if (trade.sellSent) continue;
    const price = curvePrice(state, mint);
    if (price <= 0) continue;
    if (price > trade.peakPrice) trade.peakPrice = price;
    const gain = price / trade.entryPrice - 1;
    const peakGain = trade.peakPrice / trade.entryPrice - 1;
    const heldSlots = slot - trade.entrySlot;
    const mem = memory.get(mint);
    const flow = mem ? flowStats(mem, slot) : null;

    const trailArm = trade.graduation ? GRAD_TRAIL_ARM : TRAIL_ARM;
    const trailGiveback = trade.graduation ? GRAD_TRAIL_GIVEBACK : TRAIL_GIVEBACK;
    const hardStop = trade.graduation ? GRAD_HARD_STOP : HARD_STOP;
    const timeStop = trade.graduation ? GRAD_TIME_STOP_SLOTS : TIME_STOP_SLOTS;
    let reason = '';
    if (!trade.graduation && gain >= TAKE_PROFIT) reason = 'take-profit';
    else if (peakGain >= trailArm && price <= trade.peakPrice * (1 - trailGiveback)) reason = 'trailing-stop';
    else if (gain <= hardStop) reason = 'hard-stop';
    else if (heldSlots >= timeStop && gain < TIME_STOP_MIN_GAIN) reason = 'time-stop';
    else if (
      !trade.graduation &&
      flow &&
      heldSlots >= 100 &&
      flow.sellSol > REVERSAL_RATIO * flow.buySol + 0.1 &&
      price < trade.peakPrice * 0.97
    ) {
      reason = 'flow-reversal';
    }
    if (reason === '') continue;

    trade.sellSent = true;
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    const memAfter = memory.get(mint);
    if (memAfter) memAfter.cooldownUntil = slot + COOLDOWN_SLOTS;
    openTrades.delete(mint);
  }
  return orders;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const touched = ingestBatch(state, batch);
  const orders: OrderInput[] = exitOrders(state, batch.slot);

  const caps = state.hello.caps;
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  // A sell sent this batch frees its slot only once it fills, so do not
  // count it yet; committedPositionCount already reflects holdings+pending.
  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();
  for (const order of orders) freeCash -= txFee;

  if (slotsFree <= 0 || totalEntries >= MAX_TOTAL_ENTRIES) return orders;

  const candidates: Candidate[] = [];
  for (const mint of touched) {
    const candidate = scoreCandidate(state, mint, batch.slot);
    if (candidate) candidates.push(candidate);
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const candidate of candidates) {
    if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
    if (totalEntries >= MAX_TOTAL_ENTRIES) break;
    if (!candidate.graduation && caps.max_open_positions - slotsFree >= FILLER_MAX_COMMITTED) continue;
    if (freeCash < candidate.amount + txFee) continue;
    // Keep a cash buffer so exits and later, better flow always have room.
    if (freeCash - candidate.amount < LAMPORTS_PER_SOL / 2n) continue;
    orders.push({
      side: 'buy',
      mint: candidate.mint,
      quote_lamports: candidate.amount,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    openTrades.set(candidate.mint, {
      entrySlot: batch.slot,
      entryPrice: candidate.price,
      peakPrice: candidate.price,
      sellSent: false,
      graduation: candidate.graduation,
    });
    const mem = memory.get(candidate.mint);
    if (mem) mem.entries += 1;
    totalEntries += 1;
    slotsFree -= 1;
    freeCash -= candidate.amount + txFee;
  }
  return orders;
}

await runBot({ onBatch });
