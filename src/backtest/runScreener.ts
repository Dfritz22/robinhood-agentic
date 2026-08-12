/**
 * Strategy screener: sweep many mechanical entry rules (MA crossovers, price/MA
 * trend, Donchian breakouts, momentum, MACD, RSI reversal) over cached real SPY
 * bars and rank by realized expectancy. Runs FRICTIONLESS first (a clean read on
 * whether any signal has directional edge), then re-checks the leaders with a
 * small per-side cost so a "winner" has to survive friction. No MCP calls, no
 * orders — pure offline screening for fast iteration.
 *
 * Run:  npx tsx src/backtest/runScreener.ts
 * Data: data/SPY-30minute-24mo.json (from runDayStructure.ts). Override CACHE=.
 */

import { formatCents } from "../core/money.js";
import { loadRawBars, parseHistoricals, type Bar } from "./bars.js";
import { runStanceBacktest } from "./trendBacktester.js";
import type { CostModel, BacktestResult } from "./backtester.js";
import { maCrossover, maTrend, breakout, momentum, macdCross, rsiReversal, type Strategy } from "../strategy/signals.js";

const CACHE = process.env.CACHE ?? "data/SPY-30minute-24mo.json";
const money = (c: bigint): string => (c < 0n ? `-$${formatCents(-c)}` : `$${formatCents(c)}`);
const pct = (bps: bigint): string => `${(Number(bps) / 100).toFixed(1)}%`;

function buildFactories(): ((bars: Bar[]) => Strategy)[] {
  const out: ((bars: Bar[]) => Strategy)[] = [];
  const fasts = [5, 9, 10, 20];
  const slows = [20, 50, 100, 200];
  for (const f of fasts) {
    for (const s of slows) {
      if (f >= s) continue;
      for (const useEma of [false, true]) {
        for (const short of [false, true]) {
          out.push((b) => maCrossover(b, f, s, { ema: useEma, allowShort: short }));
        }
      }
    }
  }
  for (const p of [20, 50, 100, 200]) {
    for (const short of [false, true]) out.push((b) => maTrend(b, p, { ema: false, allowShort: short }));
  }
  for (const p of [10, 20, 40, 55]) {
    for (const short of [false, true]) out.push((b) => breakout(b, p, { allowShort: short }));
  }
  for (const p of [6, 13, 26, 39]) {
    for (const short of [false, true]) out.push((b) => momentum(b, p, { allowShort: short }));
  }
  for (const short of [false, true]) {
    out.push((b) => macdCross(b, 12, 26, 9, { allowShort: short }));
    out.push((b) => macdCross(b, 5, 35, 5, { allowShort: short }));
  }
  out.push((b) => rsiReversal(b, 14, 3000n, 7000n));
  out.push((b) => rsiReversal(b, 2, 1000n, 9000n));
  return out;
}

interface Row {
  name: string;
  factory: (bars: Bar[]) => Strategy;
  res: BacktestResult;
}

/** Drop the leading constant-close block (synthetic backfill) so we screen only real bars. */
function trimSynthetic(bars: Bar[]): Bar[] {
  if (bars.length < 2) return bars;
  let i = 1;
  while (i < bars.length && bars[i]!.close === bars[0]!.close) i++;
  return i > 20 ? bars.slice(i) : bars;
}

function screen(bars: Bar[], costs: CostModel): Row[] {
  return buildFactories()
    .map((factory) => {
      const st = factory(bars);
      return { name: st.name, factory, res: runStanceBacktest(bars, st.stance, costs) };
    })
    .filter((r) => r.res.count >= 10)
    .sort((a, b) => Number(b.res.totalPnlCents - a.res.totalPnlCents));
}

function printRows(rows: Row[], limit: number): void {
  console.log(
    `${"strategy".padEnd(22)} ${"n".padStart(4)}  ${"win".padStart(6)}  ${"expeffcy".padStart(9)}  ${"total".padStart(11)}  ${"PF".padStart(5)}`,
  );
  for (const r of rows.slice(0, limit)) {
    const pf = r.res.profitFactorBps < 0n ? "inf" : (Number(r.res.profitFactorBps) / 10000).toFixed(2);
    console.log(
      `${r.name.padEnd(22)} ${String(r.res.count).padStart(4)}  ${pct(r.res.winRateBps).padStart(6)}  ` +
        `${money(r.res.expectancyCents).padStart(9)}  ${money(r.res.totalPnlCents).padStart(11)}  ${pf.padStart(5)}`,
    );
  }
}

function main(): void {
  const raw = loadRawBars(CACHE);
  if (!raw) {
    console.error(`Missing ${CACHE}. Run: npx tsx src/backtest/runDayStructure.ts first.`);
    process.exitCode = 1;
    return;
  }
  const bars = trimSynthetic(parseHistoricals(raw, "SPY"));
  const days = bars.length ? (bars[bars.length - 1]!.t - bars[0]!.t) / 86_400_000 : 0;
  console.log(`Screening on ${bars.length} real SPY bars spanning ~${days.toFixed(0)} days. $1,000 notional/trade.\n`);

  const frictionless: CostModel = { perSideBps: 0n, feeCents: 0n };
  const withCost: CostModel = { perSideBps: 2n, feeCents: 0n }; // ~2bp/side share friction

  console.log("=== FRICTIONLESS (does any signal have raw directional edge?) — top 15 ===");
  const clean = screen(bars, frictionless);
  printRows(clean, 15);

  console.log("\n=== SAME LEADERS WITH 2bp/side FRICTION (must survive costs) — top 15 ===");
  const costed = screen(bars, withCost);
  printRows(costed, 15);

  const positive = costed.filter((r) => r.res.totalPnlCents > 0n).length;
  console.log(
    `\n${positive}/${costed.length} strategies net POSITIVE after 2bp/side friction. ` +
      (positive === 0 ? "No survivor — no mechanical edge in this set." : "Survivors above warrant an options test."),
  );

  // OUT-OF-SAMPLE ROBUSTNESS: a real edge should be positive in BOTH halves,
  // not carried by a single trending stretch. Recompute per-half so indicators
  // warm up inside each window.
  const mid = Math.floor(bars.length / 2);
  const firstHalf = bars.slice(0, mid);
  const secondHalf = bars.slice(mid);
  console.log("\n=== ROBUSTNESS: top-12 leaders split into two equal halves (2bp/side) ===");
  console.log(`${"strategy".padEnd(22)} ${"H1 total".padStart(11)}  ${"H2 total".padStart(11)}  both+?`);
  let bothPositive = 0;
  for (const r of costed.slice(0, 12)) {
    const h1 = runStanceBacktest(firstHalf, r.factory(firstHalf).stance, withCost);
    const h2 = runStanceBacktest(secondHalf, r.factory(secondHalf).stance, withCost);
    const ok = h1.totalPnlCents > 0n && h2.totalPnlCents > 0n;
    if (ok) bothPositive++;
    console.log(
      `${r.name.padEnd(22)} ${money(h1.totalPnlCents).padStart(11)}  ${money(h2.totalPnlCents).padStart(11)}  ${ok ? "YES" : "no"}`,
    );
  }
  console.log(
    `\n${bothPositive}/12 leaders are positive in BOTH halves. ` +
      (bothPositive >= 6
        ? "Edge looks regime-robust — worth an options test."
        : "Edge is fragile/regime-dependent — treat with caution."),
  );
}

main();
