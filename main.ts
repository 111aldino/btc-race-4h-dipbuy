// btc-race-4h-20261129-1500 entry: dip-buy in an uptrend with a front-loaded trade-pace quota.
//
// Strategy, from measuring the dev window (1,440 one-minute cbBTC bars, +1.04% drift, very low
// 1-minute volatility): the only signal with a forward edge above the ~20-26 bps round-trip cost
// was buying a sharp dip while the trend is up (close above EMA120 and the 15-bar return at or
// below -22 bps), which averaged about +53 bps over the next 80 bars. Breakouts and momentum had
// no edge. So the core trade buys 900 USDC on that dip signal and exits at +90 bps, -110 bps, or
// after 200 bars. Because the race guardrail needs at least 20 filled orders in 240 bars while
// good signals are rare, a pace quota keeps the fill count on schedule: 1 fill per 11 bars over
// the first 240 bars, then 1 per 30. Behind pace and flat, it buys the 100 USDC minimum and exits
// quickly; behind pace while holding the core position, it sells about 105 USDC worth and rebuys
// 100 USDC on the next bar (two fills for roughly 15 bps on 100 USDC).
//
// Deterministic: no clock, no network, no randomness. Prices come only from each batch's bar.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Core dip-buy parameters (bps unless noted).
const EMA_N = 120;
const DIP_BARS = 15;
const DIP_BPS = 22;
const CORE_USDC = 900n;
const CORE_TP_BPS = 90;
const CORE_SL_BPS = 110;
const CORE_HOLD = 200;

// Quota trade parameters.
const QUOTA_USDC = 100n;
const QUOTA_TP_BPS = 12;
const QUOTA_SL_BPS = 50;
const QUOTA_HOLD = 10;
const PARTIAL_SELL_USDC = 105n;
const PARTIAL_MIN_POSITION_USDC = 250n;

const COOLDOWN_BARS = 2;
const MIN_BARS_FOR_ENTRY = 30;
// Generous cap: modelled slippage plus impact is under ~20 bps even at 900 USDC, so this only
// guards against a genuine gap between the decision close and the next open in a fast race window.
const SLIPPAGE_BPS = 800;

type Kind = 'core' | 'quota' | null;

let closes: number[] = [];
let ema: number | null = null;
let fills = 0;
let kind: Kind = null;
let avgEntryPx = 0; // USDC per cbBTC, weighted over buy fills of the open position
let entryIdx = -1; // scored-bar index of the first buy fill of the open position
let lastExitIdx = -1000;
let cycleRebuy = false;
let pendingBuy = false;
let pendingSell = false;
let pendingAge = 0;

function requiredFills(t: number): number {
  // Front-loaded pace: 1 fill per 11 bars for the first 240 bars, then 1 per 30.
  if (t <= 240) return (t + 11) / 11;
  return 251 / 11 + (t - 240) / 30;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return [];
  const priceScale = sym.price_scale;
  const qtyScale = sym.qty_scale;
  const quoteScale = state.hello.capital.quote_scale;
  const usdc = (n: bigint): bigint => n * 10n ** BigInt(quoteScale);
  const scoredIdx = batch.seq - state.warmupBars;

  // Fold fills in: count them, track the weighted entry price, clear pending flags.
  for (const f of batch.fills) {
    if (f.side === 'buy') pendingBuy = false;
    if (f.side === 'sell') pendingSell = false;
    if (f.status !== 'filled') continue;
    fills++;
    if (f.side === 'buy') {
      const px = Number(BigInt(f.price)) / 10 ** priceScale;
      const q = Number(BigInt(f.qty)) / 10 ** qtyScale;
      const held = state.positions.get(SYMBOL);
      const heldQty = held === undefined ? 0 : Number(held.qty) / 10 ** qtyScale;
      if (heldQty > 0 && q > 0) {
        // state.positions already includes this fill, so back the new qty out for the old weight.
        const oldQty = heldQty - q;
        avgEntryPx = oldQty > 0 ? (avgEntryPx * oldQty + px * q) / heldQty : px;
        if (entryIdx < 0) entryIdx = scoredIdx;
      }
    }
  }
  if (pendingBuy || pendingSell) {
    pendingAge++;
    if (pendingAge > 3) {
      pendingBuy = false;
      pendingSell = false;
      pendingAge = 0;
    }
  } else {
    pendingAge = 0;
  }

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar !== undefined) {
    const close = Number(BigInt(bar.c)) / 10 ** priceScale;
    closes.push(close);
    const k = 2 / (EMA_N + 1);
    ema = ema === null ? close : close * k + ema * (1 - k);
  }

  if (state.warmingUp || bar === undefined || ema === null) return [];

  const close = closes[closes.length - 1]!;
  const pos = state.positions.get(SYMBOL);
  const posQty = pos?.qty ?? 0n;
  const flat = posQty === 0n;
  if (flat && kind !== null && !pendingBuy) {
    kind = null;
    avgEntryPx = 0;
    entryIdx = -1;
  }
  const behind = fills < requiredFills(scoredIdx);
  const cooledDown = scoredIdx - lastExitIdx > COOLDOWN_BARS;

  // A partial-cycle rebuy decided on the previous bar goes out first.
  if (cycleRebuy && !pendingBuy) {
    cycleRebuy = false;
    if (state.cash >= usdc(QUOTA_USDC)) {
      pendingBuy = true;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: usdc(QUOTA_USDC), max_slippage_bps: SLIPPAGE_BPS }];
    }
    return [];
  }

  if (flat) {
    if (pendingBuy || !cooledDown) return [];
    const i = closes.length - 1;
    const dipSignal =
      i >= MIN_BARS_FOR_ENTRY &&
      close > ema &&
      (close / closes[i - DIP_BARS]! - 1) * 10_000 <= -DIP_BPS;
    if (dipSignal) {
      let spend = usdc(CORE_USDC);
      const room = state.weightRoom(SYMBOL);
      if (spend > room) spend = room;
      if (spend > state.cash) spend = state.cash;
      if (spend >= usdc(QUOTA_USDC)) {
        kind = 'core';
        pendingBuy = true;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS }];
      }
      return [];
    }
    if (behind && scoredIdx >= MIN_BARS_FOR_ENTRY && state.cash >= usdc(QUOTA_USDC)) {
      kind = 'quota';
      pendingBuy = true;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: usdc(QUOTA_USDC), max_slippage_bps: SLIPPAGE_BPS }];
    }
    return [];
  }

  // Holding a position: exits first, then the pace cycle.
  if (pendingSell || avgEntryPx <= 0) return [];
  const rBps = (close / avgEntryPx - 1) * 10_000;
  const held = entryIdx >= 0 ? scoredIdx - entryIdx : 0;
  const sellAll = (): OrderInput[] => {
    pendingSell = true;
    lastExitIdx = scoredIdx;
    return [{ side: 'sell', symbol: SYMBOL, qty: posQty, max_slippage_bps: SLIPPAGE_BPS }];
  };
  if (kind === 'quota') {
    if (rBps >= QUOTA_TP_BPS || rBps <= -QUOTA_SL_BPS || held >= QUOTA_HOLD) return sellAll();
    return [];
  }
  if (rBps >= CORE_TP_BPS || rBps <= -CORE_SL_BPS || held >= CORE_HOLD) return sellAll();
  if (behind && scoredIdx >= MIN_BARS_FOR_ENTRY && state.value(SYMBOL, posQty) >= usdc(PARTIAL_MIN_POSITION_USDC)) {
    const closeRaw = BigInt(bar.c);
    if (closeRaw > 0n) {
      const sellQty = (PARTIAL_SELL_USDC * 10n ** BigInt(qtyScale + priceScale)) / closeRaw;
      if (sellQty > 0n && sellQty < posQty) {
        pendingSell = true;
        cycleRebuy = true;
        return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: SLIPPAGE_BPS }];
      }
    }
  }
  return [];
}

await runBars({ onBatch });
