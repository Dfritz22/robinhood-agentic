/**
 * Stance signals for trend/breakout/oscillator strategies. Each factory returns
 * a per-bar desired STANCE ("long" | "short" | "flat") computed once over the
 * whole series with NO look-ahead (stance[i] uses only bars/closes up to i). The
 * trend backtester trades to match the stance, flipping on signal changes.
 */

import type { Bar } from "../backtest/bars.js";
import type { Direction } from "./meanReversion.js";
import { sma, ema, rsi, rollingHigh, rollingLow, macd } from "./indicators.js";

export type Stance = Direction | "flat";

export interface Strategy {
  name: string;
  stance: Stance[];
}

const closesOf = (bars: Bar[]): bigint[] => bars.map((b) => b.close);

/** Moving-average crossover: long while fast>slow, short (or flat) while fast<slow. */
export function maCrossover(
  bars: Bar[],
  fast: number,
  slow: number,
  opts: { ema?: boolean; allowShort?: boolean } = {},
): Strategy {
  const closes = closesOf(bars);
  const f = opts.ema ? ema(closes, fast) : sma(closes, fast);
  const s = opts.ema ? ema(closes, slow) : sma(closes, slow);
  const stance: Stance[] = bars.map((_, i) => {
    const fv = f[i];
    const sv = s[i];
    if (fv === undefined || sv === undefined) return "flat";
    if (fv > sv) return "long";
    if (fv < sv) return opts.allowShort ? "short" : "flat";
    return "flat";
  });
  return { name: `${opts.ema ? "EMA" : "SMA"}x ${fast}/${slow}${opts.allowShort ? " +short" : ""}`, stance };
}

/** Price vs a single MA (trend filter): long above, short/flat below. */
export function maTrend(bars: Bar[], period: number, opts: { ema?: boolean; allowShort?: boolean } = {}): Strategy {
  const closes = closesOf(bars);
  const m = opts.ema ? ema(closes, period) : sma(closes, period);
  const stance: Stance[] = bars.map((b, i) => {
    const mv = m[i];
    if (mv === undefined) return "flat";
    if (b.close > mv) return "long";
    if (b.close < mv) return opts.allowShort ? "short" : "flat";
    return "flat";
  });
  return { name: `Px>${opts.ema ? "EMA" : "SMA"}${period}${opts.allowShort ? " +short" : ""}`, stance };
}

/** Donchian channel breakout: flip long on a new N-bar high, short on a new N-bar low, else hold. */
export function breakout(bars: Bar[], period: number, opts: { allowShort?: boolean } = {}): Strategy {
  const hi = rollingHigh(bars, period);
  const lo = rollingLow(bars, period);
  const stance: Stance[] = new Array(bars.length).fill("flat");
  let cur: Stance = "flat";
  for (let i = 0; i < bars.length; i++) {
    const h = hi[i];
    const l = lo[i];
    if (h !== undefined && bars[i]!.close > h) cur = "long";
    else if (l !== undefined && bars[i]!.close < l) cur = opts.allowShort ? "short" : "flat";
    stance[i] = cur;
  }
  return { name: `Breakout ${period}${opts.allowShort ? " +short" : ""}`, stance };
}

/** RSI reversal (mean-reversion): long when oversold, short when overbought. */
export function rsiReversal(bars: Bar[], period: number, lo: bigint, hi: bigint): Strategy {
  const r = rsi(closesOf(bars), period);
  const stance: Stance[] = bars.map((_, i) => {
    const rv = r[i];
    if (rv === undefined) return "flat";
    if (rv <= lo) return "long";
    if (rv >= hi) return "short";
    return "flat";
  });
  return { name: `RSI${period} rev ${lo}/${hi}`, stance };
}

/** Time-series momentum: long if price rose over the last `period` bars, else short/flat. */
export function momentum(bars: Bar[], period: number, opts: { allowShort?: boolean } = {}): Strategy {
  const closes = closesOf(bars);
  const stance: Stance[] = bars.map((b, i) => {
    if (i < period) return "flat";
    const past = closes[i - period]!;
    if (b.close > past) return "long";
    if (b.close < past) return opts.allowShort ? "short" : "flat";
    return "flat";
  });
  return { name: `Momentum ${period}${opts.allowShort ? " +short" : ""}`, stance };
}

/** MACD histogram sign: long when MACD>signal, short when below. */
export function macdCross(
  bars: Bar[],
  fast = 12,
  slow = 26,
  signal = 9,
  opts: { allowShort?: boolean } = {},
): Strategy {
  const { hist } = macd(closesOf(bars), fast, slow, signal);
  const stance: Stance[] = bars.map((_, i) => {
    const h = hist[i];
    if (h === undefined) return "flat";
    if (h > 0n) return "long";
    if (h < 0n) return opts.allowShort ? "short" : "flat";
    return "flat";
  });
  return { name: `MACD ${fast}/${slow}/${signal}${opts.allowShort ? " +short" : ""}`, stance };
}
