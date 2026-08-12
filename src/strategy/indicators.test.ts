import { test } from "node:test";
import assert from "node:assert/strict";
import { sma, ema, rsi, rollingHigh, rollingLow, macd } from "./indicators.js";
import type { Bar } from "../backtest/bars.js";

const bar = (t: number, close: bigint, high = close, low = close): Bar => ({
  t,
  open: close,
  high,
  low,
  close,
  volume: 0,
});

test("sma: warmup undefined then rounded half-up average", () => {
  const v = [100n, 200n, 300n, 400n];
  const out = sma(v, 2);
  assert.equal(out[0], undefined);
  assert.equal(out[1], 150n); // (100+200)/2
  assert.equal(out[2], 250n);
  assert.equal(out[3], 350n);
});

test("sma: rounds half-up", () => {
  // (100 + 101)/2 = 100.5 -> 101
  const out = sma([100n, 101n], 2);
  assert.equal(out[1], 101n);
});

test("sma: period<=0 yields all undefined", () => {
  const out = sma([1n, 2n, 3n], 0);
  assert.deepEqual(out, [undefined, undefined, undefined]);
});

test("ema: seeded with SMA, then integer recurrence", () => {
  const v = [100n, 200n, 300n, 400n];
  const out = ema(v, 2);
  assert.equal(out[0], undefined);
  assert.equal(out[1], 150n); // seed = SMA(100,200)=150
  // n=2: (2*300 + 1*150)/3 = 750/3 = 250
  assert.equal(out[2], 250n);
  // (2*400 + 1*250)/3 = 1050/3 = 350
  assert.equal(out[3], 350n);
});

test("ema: shorter than period -> all undefined", () => {
  assert.deepEqual(ema([1n, 2n], 5), [undefined, undefined]);
});

test("rsi: monotonic rising closes -> 10000 (no losses)", () => {
  const v = [100n, 110n, 120n, 130n, 140n];
  const out = rsi(v, 3);
  assert.equal(out[3], 10000n);
});

test("rsi: monotonic falling closes -> 0", () => {
  const v = [140n, 130n, 120n, 110n, 100n];
  const out = rsi(v, 3);
  assert.equal(out[3], 0n);
});

test("rollingHigh/rollingLow: trailing window excludes current bar", () => {
  const bars = [bar(0, 100n, 105n, 95n), bar(1, 110n, 112n, 90n), bar(2, 120n, 130n, 118n)];
  const hi = rollingHigh(bars, 2);
  const lo = rollingLow(bars, 2);
  assert.equal(hi[0], undefined);
  assert.equal(hi[1], undefined);
  // window = bars[0..1] highs {105,112} -> 112 (excludes bar[2]'s 130)
  assert.equal(hi[2], 112n);
  // window lows {95,90} -> 90
  assert.equal(lo[2], 90n);
});

test("macd: hist = macd line - signal, aligned to input length", () => {
  const v = Array.from({ length: 40 }, (_, i) => BigInt(10000 + i * 10));
  const m = macd(v, 3, 6, 3);
  assert.equal(m.macd.length, v.length);
  assert.equal(m.signal.length, v.length);
  assert.equal(m.hist.length, v.length);
  const last = v.length - 1;
  assert.notEqual(m.macd[last], undefined);
  assert.notEqual(m.signal[last], undefined);
  assert.equal(m.hist[last], m.macd[last]! - m.signal[last]!);
});
