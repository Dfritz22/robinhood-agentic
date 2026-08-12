/**
 * Deterministic technical indicators over integer-cents bars. Every series is
 * aligned to the input length; warm-up slots are `undefined` so callers never
 * act on an unformed value (no look-ahead, no NaN). EMA/RSI use exact integer
 * recurrences so results are reproducible bit-for-bit.
 */

import type { Bar } from "../backtest/bars.js";

/** Simple moving average of the last `period` closes (round half-up). */
export function sma(values: bigint[], period: number): (bigint | undefined)[] {
  const out: (bigint | undefined)[] = new Array(values.length).fill(undefined);
  if (period <= 0) return out;
  let sum = 0n;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= period) sum -= values[i - period]!;
    if (i >= period - 1) {
      const p = BigInt(period);
      out[i] = (2n * sum + p) / (2n * p); // round half-up
    }
  }
  return out;
}

/** Exponential moving average via the integer recurrence EMA=(2p + (n-1)E)/(n+1). */
export function ema(values: bigint[], period: number): (bigint | undefined)[] {
  const out: (bigint | undefined)[] = new Array(values.length).fill(undefined);
  if (period <= 0 || values.length === 0) return out;
  const n = BigInt(period);
  // Seed with the SMA of the first `period` values.
  let seed = 0n;
  for (let i = 0; i < Math.min(period, values.length); i++) seed += values[i]!;
  if (values.length < period) return out;
  let prev = seed / n;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = (2n * values[i]! + (n - 1n) * prev) / (n + 1n);
    out[i] = prev;
  }
  return out;
}

/** Wilder's RSI (0..10000 bps) over `period`; undefined until warmed up. */
export function rsi(values: bigint[], period: number): (bigint | undefined)[] {
  const out: (bigint | undefined)[] = new Array(values.length).fill(undefined);
  if (period <= 0 || values.length <= period) return out;
  let gain = 0n;
  let loss = 0n;
  for (let i = 1; i <= period; i++) {
    const d = values[i]! - values[i - 1]!;
    if (d >= 0n) gain += d;
    else loss += -d;
  }
  let avgGain = gain / BigInt(period);
  let avgLoss = loss / BigInt(period);
  const p = BigInt(period);
  const rsiAt = (): bigint => (avgLoss === 0n ? 10000n : (10000n * avgGain) / (avgGain + avgLoss));
  out[period] = rsiAt();
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i]! - values[i - 1]!;
    const g = d >= 0n ? d : 0n;
    const l = d < 0n ? -d : 0n;
    avgGain = (avgGain * (p - 1n) + g) / p;
    avgLoss = (avgLoss * (p - 1n) + l) / p;
    out[i] = rsiAt();
  }
  return out;
}

/** Highest high over the trailing `period` bars (exclusive of the current bar). */
export function rollingHigh(bars: Bar[], period: number): (bigint | undefined)[] {
  const out: (bigint | undefined)[] = new Array(bars.length).fill(undefined);
  for (let i = 0; i < bars.length; i++) {
    if (i < period) continue;
    let hi = bars[i - period]!.high;
    for (let j = i - period + 1; j < i; j++) if (bars[j]!.high > hi) hi = bars[j]!.high;
    out[i] = hi;
  }
  return out;
}

/** Lowest low over the trailing `period` bars (exclusive of the current bar). */
export function rollingLow(bars: Bar[], period: number): (bigint | undefined)[] {
  const out: (bigint | undefined)[] = new Array(bars.length).fill(undefined);
  for (let i = 0; i < bars.length; i++) {
    if (i < period) continue;
    let lo = bars[i - period]!.low;
    for (let j = i - period + 1; j < i; j++) if (bars[j]!.low < lo) lo = bars[j]!.low;
    out[i] = lo;
  }
  return out;
}

export interface MacdSeries {
  macd: (bigint | undefined)[];
  signal: (bigint | undefined)[];
  hist: (bigint | undefined)[];
}

/** MACD line (emaFast - emaSlow), its signal EMA, and the histogram. */
export function macd(values: bigint[], fast = 12, slow = 26, signalPeriod = 9): MacdSeries {
  const ef = ema(values, fast);
  const es = ema(values, slow);
  const line: bigint[] = [];
  const lineAligned: (bigint | undefined)[] = new Array(values.length).fill(undefined);
  const idxMap: number[] = [];
  for (let i = 0; i < values.length; i++) {
    if (ef[i] !== undefined && es[i] !== undefined) {
      lineAligned[i] = ef[i]! - es[i]!;
      line.push(lineAligned[i]!);
      idxMap.push(i);
    }
  }
  const sig = ema(line, signalPeriod);
  const signalAligned: (bigint | undefined)[] = new Array(values.length).fill(undefined);
  const hist: (bigint | undefined)[] = new Array(values.length).fill(undefined);
  for (let k = 0; k < idxMap.length; k++) {
    const i = idxMap[k]!;
    if (sig[k] !== undefined) {
      signalAligned[i] = sig[k]!;
      hist[i] = lineAligned[i]! - sig[k]!;
    }
  }
  return { macd: lineAligned, signal: signalAligned, hist };
}
