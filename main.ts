// Regime ensemble rider, lot level: crash-basket capitulation,
// green-bar washout, residual convergence and uptrend momentum
// sleeves share one cash pool with paced re-entries per symbol.
// Long only; exits by sleeve take-profit, stop, trailing giveback
// or max hold. Deterministic: no clock, no randomness.
import { runBars } from './vendor/makefun-bars.ts';

const VOL = ['FARTCOIN', 'POPCAT', 'RAY', 'WIF'];
const SL = -0.04;
const EXIT_COOL = 8;
const BUY_COOL = 8;
const TRAIL_ARM = 0.04;
const TRAIL_GIVE = 0.02;
const SLOTS = 10;

type Sleeve = 'crash' | 'dip' | 'resid' | 'momo' | 'fill';
const TP: Record<Sleeve, number> = { crash: 0.07, dip: 0.035, resid: 0.04, momo: 0.06, fill: 0.04 };
const HOLD: Record<Sleeve, number> = { crash: 36, dip: 36, resid: 12, momo: 36, fill: 24 };

interface Lot {
  sym: string;
  sleeve: Sleeve;
  entryBar: number;
  refClose: number;
  notional: bigint;
  peak: number;
}

const closes = new Map<string, number[]>();
const lots: Lot[] = [];
const lastExit = new Map<string, number>();
const lastBuy = new Map<string, number>();
let basketPeak = -Infinity;
let buyCount = 0;

function ret(sym: string, k: number): number | null {
  const a = closes.get(sym);
  if (!a || a.length <= k) return null;
  return a[a.length - 1] / a[a.length - 1 - k] - 1;
}
function basketRet(k: number): number | null {
  let sum = 0;
  for (const s of VOL) {
    const r = ret(s, k);
    if (r === null) return null;
    sum += r;
  }
  return sum / VOL.length;
}
function basketLevel(): number | null {
  let sum = 0;
  for (const s of VOL) {
    const a = closes.get(s);
    if (!a || a.length === 0) return null;
    sum += Math.log(a[a.length - 1]);
  }
  return sum / VOL.length;
}
function latestClose(sym: string): number {
  const a = closes.get(sym)!;
  return a[a.length - 1];
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      let a = closes.get(bar.symbol);
      if (!a) { a = []; closes.set(bar.symbol, a); }
      a.push(Number(bar.c));
    }
    if (state.warmingUp) return [];
    const seq = state.seq;
    type Order = { side: 'buy' | 'sell'; symbol: string; notional_quote_units?: bigint; qty?: bigint; max_slippage_bps: number };
    const orders: Order[] = [];

    // Lot exits: sell the lot's share of the aggregated position.
    for (let idx = lots.length - 1; idx >= 0; idx--) {
      const lot = lots[idx];
      const pnl = latestClose(lot.sym) / lot.refClose - 1;
      lot.peak = Math.max(lot.peak, pnl);
      const age = seq - lot.entryBar;
      const trailing = lot.peak >= TRAIL_ARM && pnl <= lot.peak - TRAIL_GIVE;
      if (pnl >= TP[lot.sleeve] || pnl <= SL || age >= HOLD[lot.sleeve] || trailing) {
        const pos = state.positions.get(lot.sym);
        if (pos && pos.qty > 0n) {
          const symLots = lots.filter((l) => l.sym === lot.sym);
          const totalNotional = symLots.reduce((acc, l) => acc + l.notional, 0n);
          let qty = totalNotional > 0n ? (pos.qty * lot.notional) / totalNotional : pos.qty;
          if (qty <= 0n) qty = pos.qty;
          if (qty > pos.qty) qty = pos.qty;
          orders.push({ side: 'sell', symbol: lot.sym, qty, max_slippage_bps: 500 });
        }
        lots.splice(idx, 1);
        lastExit.set(lot.sym, seq);
      }
    }

    const level = basketLevel();
    if (level !== null) basketPeak = Math.max(basketPeak, level);
    const basketDd = level !== null && basketPeak > -Infinity ? level - basketPeak : 0;
    const b1 = basketRet(1);
    const b8 = basketRet(8);
    const b24 = basketRet(24);

    let cashLeft = state.cash;
    const buy = (sym: string, fracBps: bigint, sleeve: Sleeve): boolean => {
      if (lots.length >= SLOTS) return false;
      const room = state.weightRoom(sym);
      let notional = (state.equity * fracBps) / 10000n;
      if (notional > cashLeft) notional = cashLeft;
      if (notional > room) notional = room;
      if (notional < 500000000n) return false;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: 300 });
      cashLeft -= notional;
      lots.push({ sym, sleeve, entryBar: seq + 1, refClose: latestClose(sym), notional, peak: 0 });
      lastBuy.set(sym, seq);
      buyCount += 1;
      return true;
    };

    const cands: { score: number; sym: string; sleeve: Sleeve }[] = [];
    for (const s of VOL) {
      if (seq - (lastExit.get(s) ?? -99) < EXIT_COOL) continue;
      if (seq - (lastBuy.get(s) ?? -99) < BUY_COOL) continue;
      const r8 = ret(s, 8);
      const r24 = ret(s, 24);
      const r1 = ret(s, 1);
      if (r8 === null || b8 === null || r1 === null) continue;
      const resid = r8 - b8;
      if (basketDd <= -0.12 && b1 !== null && b1 >= -0.01) {
        cands.push({ score: -2, sym: s, sleeve: 'crash' });
      } else if ((r8 <= -0.032 || (r24 !== null && r24 <= -0.05)) && r1 >= 0) {
        cands.push({ score: Math.min(r8, r24 ?? 0), sym: s, sleeve: 'dip' });
      } else if (resid <= -0.016) {
        cands.push({ score: resid, sym: s, sleeve: 'resid' });
      } else if (b24 !== null && b24 >= 0.04 && r24 !== null && r24 >= b24) {
        cands.push({ score: -r24, sym: s, sleeve: 'momo' });
      }
    }
    cands.sort((a, b) => a.score - b.score);
    for (const cand of cands) buy(cand.sym, 2500n, cand.sleeve);

    // Trade-floor pacer for a quiet final window.
    if (seq >= 40 && seq % 8 === 0 && buyCount < 4) {
      let best: string | null = null;
      let bestR = -Infinity;
      for (const s of VOL) {
        const r = ret(s, 24) ?? ret(s, 8) ?? -Infinity;
        if (r > bestR) { bestR = r; best = s; }
      }
      if (best) buy(best, 1000n, 'fill');
    }
    return orders;
  },
});
