import { test } from "node:test";
import assert from "node:assert/strict";
import { runBacktest, type BacktestConfig } from "./backtester.js";
import type { Bar } from "./bars.js";
import type { ScalperConfig } from "../strategy/meanReversion.js";

let t = Date.parse("2026-08-10T13:30:00Z");
function bar(open: bigint, high: bigint, low: bigint, close: bigint): Bar {
  t += 5 * 60 * 1000;
  return { t, open, high, low, close, volume: 1000 };
}

const strategy: ScalperConfig = {
  lookback: 3,
  entryThresholdBps: 100n,
  takeProfitBps: 100n,
  stopLossBps: 200n,
  maxHoldBars: 3,
  allowShort: false,
};

// Three flat bars then a stretched-down close => long entry at 9800 on bar index 2.
// TP = 9898, stop = 9604.
function entryBars(): Bar[] {
  t = Date.parse("2026-08-10T13:30:00Z");
  return [
    bar(10000n, 10000n, 10000n, 10000n),
    bar(10000n, 10000n, 10000n, 10000n),
    bar(9800n, 9800n, 9800n, 9800n), // entry bar (close used for signal + entry)
  ];
}

test("long take-profit books a winning trade with correct P&L", () => {
  const bars = [...entryBars(), bar(9880n, 9900n, 9850n, 9880n)]; // high 9900 >= TP 9898
  const cfg: BacktestConfig = { strategy, costs: { perSideBps: 0n, feeCents: 0n }, notionalCents: 100_000n };
  const res = runBacktest(bars, cfg);
  assert.equal(res.count, 1);
  assert.equal(res.wins, 1);
  assert.equal(res.byReason.tp, 1);
  assert.equal(res.trades[0]!.exitCents, 9898n);
  assert.equal(res.trades[0]!.netPnlCents, 1000n); // +$10 on $1,000 notional (~+100 bps)
  assert.equal(res.trades[0]!.returnBps, 100n);
});

test("stop is taken pessimistically when a bar spans both stop and target", () => {
  const bars = [...entryBars(), bar(9800n, 9900n, 9600n, 9700n)]; // spans TP 9898 AND stop 9604
  const cfg: BacktestConfig = { strategy, costs: { perSideBps: 0n, feeCents: 0n }, notionalCents: 100_000n };
  const res = runBacktest(bars, cfg);
  assert.equal(res.count, 1);
  assert.equal(res.losses, 1);
  assert.equal(res.byReason.stop, 1);
  assert.equal(res.trades[0]!.exitCents, 9604n);
  assert.equal(res.trades[0]!.netPnlCents, -2000n); // -$20 (~-200 bps)
});

test("time stop exits at close after maxHoldBars", () => {
  // No bar hits TP/stop; force-exit at close after 3 held bars.
  const bars = [
    ...entryBars(),
    bar(9805n, 9810n, 9790n, 9805n),
    bar(9808n, 9812n, 9795n, 9808n),
    bar(9807n, 9811n, 9796n, 9806n), // held == 3 => time exit at close 9806
  ];
  const cfg: BacktestConfig = { strategy, costs: { perSideBps: 0n, feeCents: 0n }, notionalCents: 100_000n };
  const res = runBacktest(bars, cfg);
  assert.equal(res.count, 1);
  assert.equal(res.byReason.time, 1);
  assert.equal(res.trades[0]!.exitCents, 9806n);
});

test("costs (per-side bps + fixed fee) reduce net P&L", () => {
  const bars = [...entryBars(), bar(9880n, 9900n, 9850n, 9880n)];
  const cfg: BacktestConfig = { strategy, costs: { perSideBps: 10n, feeCents: 50n }, notionalCents: 100_000n };
  const res = runBacktest(bars, cfg);
  // gross +1000; per-side 10bp*$1000 = 100 each side; fee 50 => 1000 - 200 - 50 = 750
  assert.equal(res.trades[0]!.netPnlCents, 750n);
});

test("empty bar series yields a zeroed result", () => {
  const res = runBacktest([], { strategy, costs: { perSideBps: 0n, feeCents: 0n } });
  assert.equal(res.count, 0);
  assert.equal(res.winRateBps, 0n);
  assert.equal(res.profitFactorBps, -1n);
});
