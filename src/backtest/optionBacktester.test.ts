import { test } from "node:test";
import assert from "node:assert/strict";
import { backtestOptionWindow, summarizeOptionTrades, type OptionExitConfig } from "./optionBacktester.js";
import type { Bar } from "./bars.js";
import type { ScalperConfig } from "../strategy/meanReversion.js";

const BASE = Date.parse("2026-08-10T13:30:00Z");
const at = (i: number): number => BASE + i * 5 * 60 * 1000;
const spyBar = (i: number, close: bigint): Bar => ({ t: at(i), open: close, high: close, low: close, close, volume: 0 });
const optBar = (i: number, o: bigint, h: bigint, l: bigint, c: bigint): Bar => ({ t: at(i), open: o, high: h, low: l, close: c, volume: 0 });

const signal: ScalperConfig = {
  lookback: 3,
  entryThresholdBps: 100n,
  takeProfitBps: 0n,
  stopLossBps: 0n,
  maxHoldBars: 0,
  allowShort: true,
};

// SPY stretched DOWN at index 2 => long => uses the CALL series.
const spyLong: Bar[] = [spyBar(0, 10000n), spyBar(1, 10000n), spyBar(2, 9800n), spyBar(3, 9800n), spyBar(4, 9800n)];
// SPY stretched UP at index 2 => short => uses the PUT series.
const spyShort: Bar[] = [spyBar(0, 10000n), spyBar(1, 10000n), spyBar(2, 10200n), spyBar(3, 10200n), spyBar(4, 10200n)];

const flatPuts: Bar[] = [optBar(0, 300n, 300n, 300n, 300n), optBar(1, 300n, 300n, 300n, 300n), optBar(2, 300n, 300n, 300n, 300n)];
const flatCalls = flatPuts;

test("a real +8% premium move books a take-profit win", () => {
  const calls = [optBar(0, 300n, 300n, 300n, 300n), optBar(1, 300n, 300n, 300n, 300n), optBar(2, 300n, 300n, 300n, 300n), optBar(3, 300n, 330n, 295n, 320n)];
  const exit: OptionExitConfig = { takeProfitBps: 800n, stopLossBps: 5000n, maxHoldBars: 6 };
  const trades = backtestOptionWindow(spyLong, calls, flatPuts, signal, exit);
  const res = summarizeOptionTrades(trades);
  assert.equal(res.count, 1);
  assert.equal(res.wins, 1);
  assert.equal(res.byReason.tp, 1);
  assert.equal(trades[0]!.direction, "long");
  assert.equal(trades[0]!.exitCents, 324n); // 300 + ceil(8%) = 324
  assert.equal(trades[0]!.netPnlCents, 2400n); // +$24 on 1 contract
});

test("ultra-cheap options below the premium floor are skipped (no phantom fills)", () => {
  const calls = [optBar(0, 30n, 30n, 30n, 30n), optBar(1, 30n, 30n, 30n, 30n), optBar(2, 30n, 30n, 30n, 30n), optBar(3, 30n, 40n, 28n, 35n)];
  const exit: OptionExitConfig = { takeProfitBps: 800n, stopLossBps: 5000n, maxHoldBars: 6 };
  const trades = backtestOptionWindow(spyLong, calls, flatPuts, signal, exit); // default floor $0.50
  assert.equal(trades.length, 0);
});

test("take-profit is rounded UP to at least a 1-cent tick, never a $0 fill", () => {
  // 1% of a $0.60 option floors to 0 cents; the fix ceils it to a 1-cent move.
  const calls = [optBar(0, 60n, 60n, 60n, 60n), optBar(1, 60n, 60n, 60n, 60n), optBar(2, 60n, 60n, 60n, 60n), optBar(3, 60n, 61n, 59n, 60n)];
  const exit: OptionExitConfig = { takeProfitBps: 100n, stopLossBps: 5000n, maxHoldBars: 6 };
  const trades = backtestOptionWindow(spyLong, calls, flatPuts, signal, exit);
  assert.equal(trades.length, 1);
  assert.equal(trades[0]!.exitCents, 61n); // 60 + max(ceil(0.6),1) = 61
  assert.equal(trades[0]!.netPnlCents, 100n); // a real +$1 gain, not a $0 phantom
});

test("with no hard stop, an adverse move exits at the time stop (a loss)", () => {
  const calls = [optBar(0, 300n, 300n, 300n, 300n), optBar(1, 300n, 300n, 300n, 300n), optBar(2, 300n, 300n, 300n, 300n), optBar(3, 300n, 310n, 250n, 260n), optBar(4, 260n, 265n, 235n, 240n)];
  const exit: OptionExitConfig = { takeProfitBps: 800n, stopLossBps: 100000n, maxHoldBars: 2 };
  const trades = backtestOptionWindow(spyLong, calls, flatPuts, signal, exit);
  assert.equal(trades.length, 1);
  assert.equal(trades[0]!.reason, "time");
  assert.equal(trades[0]!.netPnlCents, -6000n); // (240 - 300) * 100
});

test("a short signal buys the PUT series", () => {
  const puts = [optBar(0, 300n, 300n, 300n, 300n), optBar(1, 300n, 300n, 300n, 300n), optBar(2, 300n, 300n, 300n, 300n), optBar(3, 300n, 330n, 295n, 320n)];
  const exit: OptionExitConfig = { takeProfitBps: 800n, stopLossBps: 5000n, maxHoldBars: 6 };
  const trades = backtestOptionWindow(spyShort, flatCalls, puts, signal, exit);
  assert.equal(trades.length, 1);
  assert.equal(trades[0]!.direction, "short");
  assert.equal(trades[0]!.reason, "tp");
  assert.equal(trades[0]!.netPnlCents, 2400n);
});
