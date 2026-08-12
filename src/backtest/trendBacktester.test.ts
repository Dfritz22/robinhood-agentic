import { test } from "node:test";
import assert from "node:assert/strict";
import { runStanceBacktest } from "./trendBacktester.js";
import { maCrossover } from "../strategy/signals.js";
import type { Bar } from "./bars.js";
import type { Stance } from "../strategy/signals.js";
import type { CostModel } from "./backtester.js";

const bar = (t: number, close: bigint): Bar => ({ t, open: close, high: close, low: close, close, volume: 0 });
const noCost: CostModel = { perSideBps: 0n, feeCents: 0n };

test("runStanceBacktest: long stance captures the up-move at bar close", () => {
  const bars = [bar(0, 10000n), bar(1, 11000n), bar(2, 12000n)];
  // hold long from bar0, exit at final bar close
  const stance: Stance[] = ["long", "long", "long"];
  const res = runStanceBacktest(bars, stance, noCost, 100_000n);
  assert.equal(res.count, 1);
  assert.equal(res.wins, 1);
  // entry 10000 -> exit 12000 on 100_000 notional = +20_000 cents
  assert.equal(res.totalPnlCents, 20_000n);
});

test("runStanceBacktest: flips position when stance changes", () => {
  const bars = [bar(0, 10000n), bar(1, 11000n), bar(2, 10500n)];
  const stance: Stance[] = ["long", "short", "short"];
  const res = runStanceBacktest(bars, stance, noCost, 100_000n);
  // trade 1: long 10000->11000 = +10_000; trade 2: short 11000->10500 = +4545 (rounded)
  assert.equal(res.count, 2);
  assert.equal(res.wins, 2);
});

test("runStanceBacktest: flat stance holds no position (no trades)", () => {
  const bars = [bar(0, 10000n), bar(1, 11000n), bar(2, 12000n)];
  const stance: Stance[] = ["flat", "flat", "flat"];
  const res = runStanceBacktest(bars, stance, noCost);
  assert.equal(res.count, 0);
  assert.equal(res.totalPnlCents, 0n);
});

test("runStanceBacktest: friction reduces pnl by 2 sides + fee", () => {
  const bars = [bar(0, 10000n), bar(1, 11000n)];
  const stance: Stance[] = ["long", "long"];
  const costs: CostModel = { perSideBps: 100n, feeCents: 5n }; // 1% per side
  const res = runStanceBacktest(bars, stance, costs, 100_000n);
  // gross +10_000; perSide = 100_000*100/10000 = 1000; net = 10_000 - 2000 - 5 = 7_995
  assert.equal(res.totalPnlCents, 7_995n);
});

test("maCrossover signal drives a profitable long in a clean uptrend", () => {
  const bars = Array.from({ length: 30 }, (_, i) => bar(i, BigInt(10000 + i * 100)));
  const strat = maCrossover(bars, 3, 10);
  const res = runStanceBacktest(bars, strat.stance, noCost);
  assert.ok(res.totalPnlCents > 0n);
});
