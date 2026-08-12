/**
 * Options backtest on REAL SPY option prices.
 *
 * For each of the last several daily expirations, this: (1) slices cached SPY
 * 5-minute bars for the ~3 trading days leading into that expiration, (2) picks
 * a slightly-OTM call and put (near ATM at the window's start), (3) fetches
 * those EXPIRED contracts' real intraday traded bars, and (4) runs the SPY
 * mean-reversion signal expressed as buying the call (long) or put (short),
 * managing exits on the option's own premium. Aggregates trades across all
 * windows and prints win rate / expectancy / profit factor per exit config.
 *
 * Requires the SPY cache from `npm run backtest` (data/SPY-5minute.json).
 * Read-only: places NO orders.  Run:  npm run backtest:options
 */

import { connectRobinhood } from "../mcp/connection.js";
import { formatCents } from "../core/money.js";
import { parseHistoricals, loadRawBars, type Bar } from "./bars.js";
import { resolveContract, fetchContractBars } from "./optionData.js";
import {
  backtestOptionWindow,
  summarizeOptionTrades,
  type OptionExitConfig,
  type OptionCostModel,
} from "./optionBacktester.js";
import type { BacktestResult } from "./backtester.js";
import type { ScalperConfig } from "../strategy/meanReversion.js";
import type { Trade } from "./backtester.js";

const SPY_CACHE = process.env.CACHE ?? "data/SPY-5minute.json";
const N_EXPIRATIONS = Number(process.env.EXPIRATIONS ?? 8);
const OTM_OFFSET = Number(process.env.OTM_OFFSET ?? 1); // dollars out-of-the-money
const DAY = 24 * 60 * 60 * 1000;

const signalCfg: ScalperConfig = {
  lookback: 20,
  entryThresholdBps: 15n,
  takeProfitBps: 0n, // unused by option engine (exits come from OptionExitConfig)
  stopLossBps: 0n,
  maxHoldBars: 0,
  allowShort: true,
};

const money = (c: bigint): string => (c < 0n ? `-$${formatCents(-c)}` : `$${formatCents(c)}`);
const pct = (bps: bigint): string => `${(Number(bps) / 100).toFixed(1)}%`;

/** Last N weekdays strictly before `ref` (UTC calendar), as YYYY-MM-DD. */
function recentWeekdays(ref: Date, n: number): string[] {
  const out: string[] = [];
  const d = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate()));
  while (out.length < n) {
    d.setUTCDate(d.getUTCDate() - 1);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

interface Window {
  expiration: string;
  spy: Bar[];
  callBars: Bar[];
  putBars: Bar[];
  callStrike: number;
  putStrike: number;
}

function printResult(label: string, res: BacktestResult): void {
  const pf = res.profitFactorBps < 0n ? "inf" : (Number(res.profitFactorBps) / 10000).toFixed(2);
  console.log(
    `${label.padEnd(26)} ` +
      `n=${String(res.count).padStart(4)}  ` +
      `win=${pct(res.winRateBps).padStart(6)}  ` +
      `exp/trade=${money(res.expectancyCents).padStart(9)}  ` +
      `total=${money(res.totalPnlCents).padStart(10)}  ` +
      `PF=${pf.padStart(5)}  ` +
      `maxDD=${money(res.maxDrawdownCents).padStart(9)}  ` +
      `[tp=${res.byReason.tp} stop=${res.byReason.stop} time=${res.byReason.time}]`,
  );
}

async function main(): Promise<void> {
  const raw = loadRawBars(SPY_CACHE);
  if (!raw) {
    console.error(`Missing ${SPY_CACHE}. Run \`npm run backtest\` first to cache SPY bars.`);
    process.exitCode = 1;
    return;
  }
  const spyAll = parseHistoricals(raw, "SPY");
  const expirations = recentWeekdays(new Date(), N_EXPIRATIONS);
  console.log(`SPY cache: ${spyAll.length} bars. Testing expirations: ${expirations.join(", ")}`);
  console.log(`Contract: ${OTM_OFFSET}-dollar OTM call/put, ~3 trading days into expiry.\n`);

  const conn = await connectRobinhood({});
  const windows: Window[] = [];
  try {
    for (const exp of expirations) {
      const expMs = Date.parse(`${exp}T00:00:00Z`);
      const startMs = expMs - 4 * DAY; // ~3 trading days of lead-in
      const endMs = expMs + DAY; // through expiration day
      const spy = spyAll.filter((b) => b.t >= startMs && b.t < endMs);
      if (spy.length < signalCfg.lookback + 5) {
        console.log(`  ${exp}: skip (only ${spy.length} SPY bars in window)`);
        continue;
      }
      const spot = Number(spy[0]!.close) / 100;
      const callStrike = Math.round(spot) + OTM_OFFSET;
      const putStrike = Math.round(spot) - OTM_OFFSET;
      const startISO = new Date(startMs).toISOString();
      const endISO = new Date(endMs).toISOString();

      const [call, put] = await Promise.all([
        resolveContract(conn.client, { underlying: "SPY", expiration: exp, strike: callStrike, type: "call", state: "expired" }),
        resolveContract(conn.client, { underlying: "SPY", expiration: exp, strike: putStrike, type: "put", state: "expired" }),
      ]);
      if (!call || !put) {
        console.log(`  ${exp}: skip (call@${callStrike}=${!!call}, put@${putStrike}=${!!put} unresolved)`);
        continue;
      }
      const [callBars, putBars] = await Promise.all([
        fetchContractBars(conn.client, call.id, startISO, endISO),
        fetchContractBars(conn.client, put.id, startISO, endISO),
      ]);
      console.log(
        `  ${exp}: spot~${spot.toFixed(2)} call@${callStrike}(${callBars.length}b) put@${putStrike}(${putBars.length}b) spyWin=${spy.length}b`,
      );
      if (callBars.length < 5 || putBars.length < 5) continue;
      windows.push({ expiration: exp, spy, callBars, putBars, callStrike, putStrike });
    }
  } finally {
    await conn.close();
  }

  if (windows.length === 0) {
    console.error("No usable windows resolved.");
    process.exitCode = 1;
    return;
  }

  // "Patient" exits: small take-profit, but WIDE or NO hard stop and much longer
  // holds — modeling the user's real style of sitting through ordinary dips and
  // only bailing on severe moves. stop=100000bp (1000%) is effectively "no stop"
  // (premium can only fall to 0). maxHoldBars in 5-min bars: 24=2h, 78=~1 day.
  const NO_STOP = 100000n;
  const sweep: Array<[string, OptionExitConfig]> = [
    ["tp10% stop15% hold30m", { takeProfitBps: 1000n, stopLossBps: 1500n, maxHoldBars: 6 }],
    ["tp10% stop40% hold2h", { takeProfitBps: 1000n, stopLossBps: 4000n, maxHoldBars: 24 }],
    ["tp15% stop50% hold2h", { takeProfitBps: 1500n, stopLossBps: 5000n, maxHoldBars: 24 }],
    ["tp8% NOstop hold2h", { takeProfitBps: 800n, stopLossBps: NO_STOP, maxHoldBars: 24 }],
    ["tp10% NOstop hold1d", { takeProfitBps: 1000n, stopLossBps: NO_STOP, maxHoldBars: 78 }],
    ["tp15% NOstop hold1d", { takeProfitBps: 1500n, stopLossBps: NO_STOP, maxHoldBars: 78 }],
    ["tp20% NOstop hold1d", { takeProfitBps: 2000n, stopLossBps: NO_STOP, maxHoldBars: 78 }],
  ];

  const runAll = (exit: OptionExitConfig, costs: OptionCostModel): BacktestResult => {
    const all: Trade[] = [];
    for (const w of windows) all.push(...backtestOptionWindow(w.spy, w.callBars, w.putBars, signalCfg, exit, costs));
    return summarizeOptionTrades(all);
  };

  console.log(`\n=== Real SPY options, FRICTIONLESS (you said SPY spread ~ 0) — 1 contract, $100/pt ===`);
  for (const [label, exit] of sweep) printResult(label, runAll(exit, { perSideBps: 0n, feeCents: 0n }));

  console.log(`\n=== Same, with a small premium spread (50bp/side ~= 1c on a $2 option) for sensitivity ===`);
  for (const [label, exit] of sweep) printResult(label, runAll(exit, { perSideBps: 50n, feeCents: 0n }));

  console.log(
    "\nReminder: historicals are TRADED prices, so real spread isn't in the data — the\n" +
      "frictionless rows are the optimistic case. P&L is per 1 contract (x100 multiplier);\n" +
      "theta decay IS included because it's baked into the real option bars.",
  );
}

main().catch((err) => {
  console.error("option backtest failed:", err);
  process.exitCode = 1;
});
