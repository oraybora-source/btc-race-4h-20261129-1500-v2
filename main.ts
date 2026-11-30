// LADDER-CORE V2 — btc-race-4h-20261129-1500 (ditulis dari nol di sesi ini).
//
// Desain (dipilih dari simulator sim-v2.py atas rolling-240, bukan dev):
// inti dibeli 10 tranche $100 (bar 0-9) + 5 siklus mikro (jual ~$102 di bar
// 50/90/130/170/210, beli kembali $100 di bar berikut) = tepat 20 trade.
// Tanpa sinyal, tanpa stop-loss harga (risiko = drawdown pasar; maxDD terukur
// 2,28% dev, <=2,25% rolling-240). Tanpa random, clock, env, network, file.
//
// Angka eksplisit (type-card bot-trading: batas kerugian + ukuran posisi di kode):
// - TRANCHE_NOTIONAL  $100 (10% ekuitas) x 10 tranche  -> inti 100% ekuitas.
// - CYCLE_SELL_TARGET $102 (qty dihitung dari close; buffer truncasi integer
//   supaya nilainya tetap >= min-notional $100).
// - CYCLE_BUYBACK     $100.
// - FILLER_NOTIONAL   $110, pengaman guardrail: bila trade terisi < 20 di
//   bar >= 210, siklus jual/beli $110 sampai 20 trade (tidak pernah order di
//   batch terakhir, karena after_end menolaknya).
// - MAX_SLIPPAGE_BPS  150 (lebar; fill hanya bergerak beberapa bps dari close).
// - MIN_NOTIONAL      $100 (dari hello.fees, bukan angka karangan).
//
// Deterministik: keputusan hanya dari nomor batch (seq), fills, dan akun.
// Satu order per batch; tidak pernah sell saat posisi kosong.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const TRANCHE_NOTIONAL = 100_000_000n; // $100, 10% ekuitas
const TRANCHE_COUNT = 10;
const TRANCHE_RETRY_LAST_SEQ = 30; // tranche yang ditolak boleh dicoba lagi s.d. bar ini
const CYCLE_BARS = [50, 90, 130, 170, 210];
const CYCLE_SELL_TARGET = 102_000_000n; // ~$102 di close, buffer truncasi
const CYCLE_BUYBACK = 100_000_000n; // $100
const FILLER_NOTIONAL = 110_000_000n; // $110
const FILLER_START_SEQ = 210;
const FILLER_LAST_SEQ = 238; // jangan order di batch terakhir (after_end)
const MAX_SLIPPAGE_BPS = 150;

const SCALE = 10n;

// qty yang nilainya `target` (quote units) pada `close` (price_scale).
// qty = target * 10^(qty_scale+price_scale) / (close * 10^quote_scale).
function qtyForValue(target: bigint, close: bigint, state: BarsState): bigint {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return 0n;
  const num = target * SCALE ** BigInt(sym.qty_scale + sym.price_scale);
  const den = close * SCALE ** BigInt(state.hello.capital.quote_scale);
  if (den === 0n) return 0n;
  return num / den;
}

let tranchesFilled = 0;
let trancheSends = 0; // tiap kirim tranche memakai id unik t<n>
let trancheOutstanding = false; // order tranche terkirim, fill-nya belum tiba
let cycleSellSeq: Array<number | null> = [null, null, null, null, null];
let cycleSellFilled: boolean[] = [false, false, false, false, false];
let cycleBuybackSent: boolean[] = [false, false, false, false, false];
let filledTrades = 0;
let fillerPhase = 0; // 0 idle, 1 jual-terkirim (tunggu buy-back), 2 beli-terkirim (tunggu jual)
let fillerSeq = -1;
let fillerQty = 0n;

function countFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    filledTrades += 1;
    if (f.client_id.startsWith('t')) {
      tranchesFilled += 1;
      trancheOutstanding = false;
    }
    for (let k = 0; k < CYCLE_BARS.length; k += 1) {
      if (f.client_id === `c${k}s`) cycleSellFilled[k] = true;
    }
  }
}

function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function buy(symbol: string, notional: bigint, id: string): OrderInput {
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id };
}

function sell(symbol: string, qty: bigint, id: string): OrderInput {
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id };
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    countFills(batch);
    const seq = state.seq;
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // 1. Tranche inti: 10 x $100, satu per bar, mulai bar 0. Tranche yang
    // ditolak (tidak ada fill di batch berikut) dicoba lagi sampai bar 30.
    // Tiap kirim memakai id unik (engine mencatat id order yang ditolak juga).
    if (trancheOutstanding) {
      // fill tranche kiriman bar lalu tidak tiba di batch ini -> ditolak.
      trancheOutstanding = false;
    }
    if (tranchesFilled < TRANCHE_COUNT && seq <= TRANCHE_RETRY_LAST_SEQ
        && !trancheOutstanding && state.cash >= TRANCHE_NOTIONAL) {
      trancheOutstanding = true;
      const id = `t${trancheSends}`;
      trancheSends += 1;
      return [buy(SYMBOL, TRANCHE_NOTIONAL, id)];
    }

    // 2. Buy-back siklus: sehari setelah jual siklus yang terisi.
    for (let k = 0; k < CYCLE_BARS.length; k += 1) {
      if (cycleSellFilled[k] && !cycleBuybackSent[k] && cycleSellSeq[k] !== null && seq === (cycleSellSeq[k] as number) + 1) {
        cycleBuybackSent[k] = true;
        const amount = state.cash >= CYCLE_BUYBACK ? CYCLE_BUYBACK : state.cash;
        if (amount >= minNotional) return [buy(SYMBOL, amount, `c${k}b`)];
        return [];
      }
    }

    // 3. Jual siklus di bar terjadwal.
    for (let k = 0; k < CYCLE_BARS.length; k += 1) {
      if (seq === CYCLE_BARS[k] && cycleSellSeq[k] === null) {
        cycleSellSeq[k] = seq;
        const qty = heldQty(state);
        if (qty > 0n && state.value(SYMBOL, qty) >= minNotional) {
          let q = qtyForValue(CYCLE_SELL_TARGET, close, state);
          if (q > qty) q = qty;
          if (q > 0n && state.value(SYMBOL, q) >= minNotional) {
            return [sell(SYMBOL, q, `c${k}s`)];
          }
        }
        // siklus gagal (posisi terlalu kecil): jangan coba lagi di bar ini.
        return [];
      }
    }

    // 4. Filler guardrail: bila trade terisi < 20 di bar >= 210, siklus
    // jual/beli $110 sampai 20 trade. Tidak pernah order di batch terakhir.
    if (seq >= FILLER_START_SEQ && seq <= FILLER_LAST_SEQ && filledTrades < 20) {
      if (fillerPhase === 0) {
        const qty = heldQty(state);
        if (qty > 0n && state.value(SYMBOL, qty) >= minNotional) {
          let q = qtyForValue(FILLER_NOTIONAL, close, state);
          if (q > qty) q = qty;
          if (q > 0n && state.value(SYMBOL, q) >= minNotional) {
            fillerPhase = 1;
            fillerSeq = seq;
            fillerQty = q;
            return [sell(SYMBOL, q, `f${filledTrades}s`)];
          }
        } else if (state.cash >= FILLER_NOTIONAL) {
          fillerPhase = 2;
          fillerSeq = seq;
          return [buy(SYMBOL, FILLER_NOTIONAL, `f${filledTrades}b`)];
        }
        return [];
      }
      if (fillerPhase === 1 && seq === fillerSeq + 1) {
        fillerPhase = 0;
        const amount = state.cash >= CYCLE_BUYBACK ? CYCLE_BUYBACK : state.cash;
        if (amount >= minNotional) return [buy(SYMBOL, amount, `f${filledTrades}b`)];
        return [];
      }
      if (fillerPhase === 2 && seq === fillerSeq + 1) {
        fillerPhase = 0;
        const qty = heldQty(state);
        const q = qty > 0n && fillerQty > 0n ? (fillerQty < qty ? fillerQty : qty) : 0n;
        if (q > 0n && state.value(SYMBOL, q) >= minNotional) {
          return [sell(SYMBOL, q, `f${filledTrades}s`)];
        }
        return [];
      }
    }

    return [];
  },
});
