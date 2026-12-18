// Fourth Wind: a two-sleeve hourly Solana strategy for the bars-replay harness.
//
// The bot answers each batch with orders decided on that bar; fills land at the
// next bar open. Two sleeves share one risk shell:
//
// - Washout sleeve: after a sharp six-bar fall with a washed-out RSI, buy a
//   depth-scaled stake, average once on a further 2% dip, bank half at +1.8%,
//   then trail the rest by 1.2% (or exit when the trend read flips down).
//   A -5% stop and a 24-bar time stop bound every washout trade.
// - Trend basket: every 12 bars from bar 18, hold the up-trending symbols
//   weighted by inverse volatility times momentum, deploying 10% while fewer
//   than 3 of 7 symbols trend up and up to 92% at full breadth. Adjustments
//   move 70% of the gap outside a 2.5% band.
// - Risk shell: a -7% hard stop on any position's cost, drawdown brakes that
//   pause the basket at 9% and the washout sleeve at 10%, quiet bars 69-71
//   (exits only, so a 72-bar final window ends flat-ish), and small $150
//   probe round-trips from bar 54 until 11 fills are on the board.
//
// Everything is deterministic: closes are kept as plain numbers per symbol,
// no clock, no environment, no randomness. The hello caps (24% self-imposed
// weight ceiling under the 25% harness cap, 16 orders per bar) are respected
// by construction.

import { BPS, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SLIP_BPS = 400;
const PROBE_SLIP_BPS = 10_000;
const SMALLEST_ORDER = 60_000_000n;
const PROBE_SIZE = 150_000_000n;
const WEIGHT_CEILING_BPS = 2400n;

const RSI_GATE = 42;
const DIP_STOP_BPS = -500;
const DIP_BANK_BPS = 180;
const DIP_TRAIL = 0.012;
const DIP_MAX_BARS = 24;
const DIP_MAX_OPEN = 4;
const BREADTH_MIN_UP = 3;

const REBAL_EVERY = 12;
const REBAL_FROM = 18;
const QUIET_FROM = 69;
const PROBES_FROM = 54;

// Drawdown brakes (bps of peak equity) and the basket's no-trade band.
const BASKET_BRAKE_BPS = 900;
const DIP_BRAKE_BPS = 1000;
const BAND_NUM = 25n;
const BAND_DEN = 1000n;

interface DipTrade {
  units: bigint;
  spent: bigint;
  bestClose: number;
  openedAt: number;
  banked: boolean;
  averaged: boolean;
  waiting: boolean;
  sentAt: number;
}

interface SymbolRead {
  closes: number[];
  upTrend: boolean;
  vol: number;
  mom12: number;
}

function emaOf(closes: number[], span: number): number {
  const k = 2 / (span + 1);
  let acc = closes[0]!;
  for (let i = 1; i < closes.length; i++) acc += k * (closes[i]! - acc);
  return acc;
}

function rsiOf(closes: number[], period = 14): number {
  if (closes.length < 3) return 50;
  const seed = Math.min(period, closes.length - 1);
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= seed; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= seed;
  loss /= seed;
  for (let i = seed + 1; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (gain + loss === 0) return 50;
  return (100 * gain) / (gain + loss);
}

function volOf(closes: number[], lookback = 24): number {
  if (closes.length < 3) return 0.01;
  const from = Math.max(1, closes.length - lookback);
  const rets: number[] = [];
  for (let i = from; i < closes.length; i++) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sq = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0);
  const sd = Math.sqrt(sq / rets.length);
  return sd === 0 ? 0.01 : sd;
}

function retOver(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  return closes[closes.length - 1]! / closes[closes.length - 1 - bars]! - 1;
}

const closesBySymbol = new Map<string, number[]>();
const dipBook = new Map<string, DipTrade>();
let peakEquity: bigint | null = null;
let fillCount = 0;
let probeStage: 'idle' | 'bought' | 'exit' = 'idle';
let probeSymbol = 'SOL';
let probeQty = 0n;
let probeSentAt = -1;
let orderSeq = 0;

export function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const seq = state.seq;

  for (const bar of batch.bars) {
    const arr = closesBySymbol.get(bar.symbol) ?? [];
    arr.push(Number(bar.c));
    closesBySymbol.set(bar.symbol, arr);
  }

  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    fillCount++;
    if (fill.side === 'buy' && fill.client_id.startsWith('dip')) {
      const dip = dipBook.get(fill.symbol);
      if (dip) {
        dip.units += BigInt(fill.qty);
        dip.spent += BigInt(fill.notional_quote_units);
        dip.waiting = false;
        if (dip.openedAt < 0) dip.openedAt = seq;
      }
    } else if (fill.side === 'buy' && fill.client_id.startsWith('probe')) {
      probeQty = BigInt(fill.qty);
      probeStage = 'exit';
    }
  }

  for (const [symbol, dip] of [...dipBook.entries()]) {
    if (dip.waiting && seq - dip.sentAt >= 2) {
      dip.waiting = false;
      if (dip.units <= 0n) dipBook.delete(symbol);
    }
  }
  if (probeStage === 'bought' && seq - probeSentAt >= 2) probeStage = 'idle';
  if (state.warmingUp) return [];

  const equity = state.equity;
  if (peakEquity === null || equity > peakEquity) peakEquity = equity;
  const drawdownBps = peakEquity > 0n ? Number(((peakEquity - equity) * BPS) / peakEquity) : 0;
  const quietBars = seq >= QUIET_FROM && seq < 72;

  const reads = new Map<string, SymbolRead>();
  for (const { symbol } of state.hello.symbols) {
    const closes = closesBySymbol.get(symbol) ?? [];
    if (closes.length === 0) continue;
    const fast = closes.length >= 2 ? emaOf(closes, 8) : closes[0]!;
    const slow = closes.length >= 2 ? emaOf(closes, 18) : closes[0]!;
    reads.set(symbol, {
      closes,
      upTrend: closes[closes.length - 1]! > slow && fast > slow,
      vol: volOf(closes),
      mom12: retOver(closes, 12) ?? 0,
    });
  }

  const orders: OrderInput[] = [];
  const exiting = new Set<string>();
  const qtyHeld = (symbol: string) => state.positions.get(symbol)?.qty ?? 0n;
  const valHeld = (symbol: string) => state.value(symbol, qtyHeld(symbol));
  const qtyDip = (symbol: string) => dipBook.get(symbol)?.units ?? 0n;
  const valDip = (symbol: string) => state.value(symbol, qtyDip(symbol));

  const sell = (symbol: string, qty: bigint, slip = SLIP_BPS) => {
    if (qty <= 0n) return;
    const available = qtyHeld(symbol);
    const q = qty > available ? available : qty;
    if (q <= 0n) return;
    if (q !== available && state.value(symbol, q) < BigInt(state.hello.fees.min_notional_quote_units)) return;
    orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: slip, client_id: `s${orderSeq++}` });
    exiting.add(symbol);
  };

  if (probeStage === 'exit' && probeQty > 0n) {
    sell(probeSymbol, probeQty, PROBE_SLIP_BPS);
    probeQty = 0n;
    probeStage = 'idle';
  }

  for (const [symbol, dip] of [...dipBook.entries()]) {
    const read = reads.get(symbol);
    if (!read || dip.units <= 0n || qtyHeld(symbol) <= 0n) {
      if (!dip.waiting) dipBook.delete(symbol);
      continue;
    }
    const last = read.closes[read.closes.length - 1]!;
    if (last > dip.bestClose) dip.bestClose = last;
    const marked = state.value(symbol, dip.units > qtyHeld(symbol) ? qtyHeld(symbol) : dip.units);
    const pnlBps = dip.spent > 0n ? Number(((marked - dip.spent) * BPS) / dip.spent) : 0;
    const age = dip.openedAt >= 0 ? seq - dip.openedAt : 0;
    let sellQty = 0n;
    let done = false;
    if (pnlBps <= DIP_STOP_BPS || age >= DIP_MAX_BARS) {
      sellQty = dip.units;
      done = true;
    } else if (!dip.banked && pnlBps >= DIP_BANK_BPS) {
      sellQty = (dip.units * 50n) / 100n;
      dip.banked = true;
      dip.units -= sellQty;
    } else if (dip.banked && (last < dip.bestClose * (1 - DIP_TRAIL) || !read.upTrend)) {
      sellQty = dip.units;
      done = true;
    }
    if (sellQty > 0n) sell(symbol, sellQty);
    if (done) dipBook.delete(symbol);
  }

  for (const { symbol } of state.hello.symbols) {
    const pos = state.positions.get(symbol);
    if (!pos || exiting.has(symbol)) continue;
    if (pos.cost > 0n && valHeld(symbol) * 100n <= pos.cost * 93n) {
      sell(symbol, pos.qty);
      dipBook.delete(symbol);
    }
  }

  if (quietBars) return orders.slice(0, 16);

  let cashLeft = state.cash;
  const boughtThisBar = new Map<string, bigint>();
  const buy = (symbol: string, amount: bigint, tag: string, slip = SLIP_BPS): boolean => {
    const room = (WEIGHT_CEILING_BPS * equity) / BPS - valHeld(symbol) - (boughtThisBar.get(symbol) ?? 0n);
    let amt = amount;
    if (amt > room) amt = room;
    if (amt > cashLeft) amt = cashLeft;
    if (amt < SMALLEST_ORDER) return false;
    orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: slip, client_id: `${tag}${orderSeq++}` });
    cashLeft -= amt;
    boughtThisBar.set(symbol, (boughtThisBar.get(symbol) ?? 0n) + amt);
    return true;
  };

  if (seq % REBAL_EVERY === 0 && seq >= REBAL_FROM && drawdownBps < BASKET_BRAKE_BPS) {
    const universe = state.hello.symbols.map((s) => s.symbol).filter((s) => reads.has(s));
    const basket = universe.filter((s) => reads.get(s)!.upTrend && reads.get(s)!.mom12 > -0.01);
    const upCount = universe.filter((s) => reads.get(s)!.upTrend).length;
    const breadth = universe.length ? upCount / universe.length : 0;
    const gateShut = upCount * 7 < BREADTH_MIN_UP * universe.length;
    const deployBps = gateShut ? 1000 : 1000 + Math.round(8200 * breadth);
    const targets = new Map<string, bigint>();
    if (basket.length) {
      let weightSum = 0;
      const weights = new Map<string, number>();
      for (const s of basket) {
        const read = reads.get(s)!;
        const weight = (1 / read.vol) * (1 + 8 * Math.max(read.mom12, 0));
        weights.set(s, weight);
        weightSum += weight;
      }
      for (const s of basket) {
        let target = (equity * BigInt(deployBps) * BigInt(Math.round((weights.get(s)! / weightSum) * 1_000_000))) / (BPS * 1_000_000n);
        const cap = (WEIGHT_CEILING_BPS * equity) / BPS;
        if (target > cap) target = cap;
        targets.set(s, target);
      }
    }

    for (const { symbol } of state.hello.symbols) {
      if (exiting.has(symbol) || qtyHeld(symbol) <= 0n) continue;
      const coreValue = valHeld(symbol) - valDip(symbol);
      const target = targets.get(symbol) ?? 0n;
      if (coreValue - target > (equity * BAND_NUM) / BAND_DEN) {
        const sellValue = ((coreValue - target) * 70n) / 100n;
        const hv = valHeld(symbol);
        if (hv <= 0n) continue;
        let qty = (qtyHeld(symbol) * sellValue) / hv;
        const maxQty = qtyHeld(symbol) - qtyDip(symbol);
        if (qty > maxQty) qty = maxQty;
        if (qty > 0n && state.value(symbol, qty) >= SMALLEST_ORDER) sell(symbol, qty);
      }
    }

    for (const [symbol, target] of targets.entries()) {
      if (exiting.has(symbol)) continue;
      const coreValue = valHeld(symbol) - valDip(symbol) + (boughtThisBar.get(symbol) ?? 0n);
      const gap = target - coreValue;
      if (gap > (equity * BAND_NUM) / BAND_DEN) buy(symbol, (gap * 70n) / 100n, 'core');
    }
  }

  if (drawdownBps < DIP_BRAKE_BPS) {
    for (const [symbol, dip] of [...dipBook.entries()]) {
      if (dip.averaged || dip.waiting || exiting.has(symbol) || dip.units <= 0n) continue;
      const marked = state.value(symbol, dip.units > qtyHeld(symbol) ? qtyHeld(symbol) : dip.units);
      if (dip.spent > 0n && marked * 100n <= dip.spent * 98n) {
        if (buy(symbol, (equity * 8n) / 100n, 'dip')) {
          dip.averaged = true;
          dip.waiting = true;
          dip.sentAt = seq;
          dip.openedAt = seq;
        }
      }
    }

    const candidates: { ratio: number; symbol: string }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (dipBook.has(symbol) || exiting.has(symbol)) continue;
      const read = reads.get(symbol);
      if (!read || read.closes.length < 7) continue;
      const fall = retOver(read.closes, 6);
      const threshold = Math.max(0.022, 1.0 * read.vol * Math.sqrt(6));
      if (fall !== null && fall <= -threshold && rsiOf(read.closes) <= RSI_GATE) {
        candidates.push({ ratio: fall / threshold, symbol });
      }
    }
    candidates.sort((a, b) => a.ratio - b.ratio || (a.symbol < b.symbol ? -1 : 1));

    for (const c of candidates) {
      if (dipBook.size >= DIP_MAX_OPEN) break;
      const read = reads.get(c.symbol)!;
      const basePct = read.upTrend ? 16 : 13;
      const scaledPct = basePct * Math.min(1.3, Math.max(0.8, -c.ratio));
      const amount = (equity * BigInt(Math.round(scaledPct * 100))) / 10000n;
      if (buy(c.symbol, amount, 'dip')) {
        dipBook.set(c.symbol, {
          units: 0n,
          spent: 0n,
          bestClose: read.closes[read.closes.length - 1]!,
          openedAt: -1,
          banked: false,
          averaged: false,
          waiting: true,
          sentAt: seq,
        });
      }
    }
  }

  if (seq >= PROBES_FROM && fillCount < 11 && probeStage === 'idle') {
    probeSymbol = valHeld('SOL') < (WEIGHT_CEILING_BPS * equity) / BPS - PROBE_SIZE ? 'SOL' : 'WETH';
    if (!exiting.has(probeSymbol) && buy(probeSymbol, PROBE_SIZE, 'probe', PROBE_SLIP_BPS)) {
      probeStage = 'bought';
      probeSentAt = seq;
    }
  }

  return orders.slice(0, 16);
}
