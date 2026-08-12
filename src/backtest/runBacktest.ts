/**
 * Backtest the mean-reversion scalper on REAL SPY bars.
 *
 * Fetches (and caches) get_equity_historicals, then runs the strategy across a
 * small parameter sweep with a share-level cost model and prints win rate,
 * expectancy, profit factor, drawdown, and exit-reason mix. This is the honest
 * gate: shares first (near-zero friction => a clean read on whether the SIGNAL
 * has any edge) BEFORE spending a cent, and long before adding the far costlier
 * options layer.
 *
 * Read-only: it fetches market data and places NO orders.
 *
 * Run (uses cache if present):   npx tsx src/backtest/runBacktest.ts
 * Force a fresh fetch:           REFRESH=YES npx tsx src/backtest/runBacktest.ts
 * Tune window/interval:          DAYS=45 INTERVAL=5minute npx tsx src/backtest/runBacktest.ts
 */

import { connectRobinhood } from "../mcp/connection.js";
import { formatCents } from "../core/money.js";
import { parseHistoricals, saveRawBars, loadRawBars, type Bar } from "./bars.js";
import { runBacktest, type BacktestResult, type CostModel } from "./backtester.js";
import type { ScalperConfig } from "../strategy/meanReversion.js";

const SYMBOL = "SPY";
const DAYS = Number(process.env.DAYS ?? 30);
const INTERVAL = process.env.INTERVAL ?? "5minute";
const CACHE = process.env.CACHE ?? `data/${SYMBOL}-${INTERVAL}.json`;
const REFRESH = process.env.REFRESH === "YES";

function unwrap(payload: unknown): unknown {
  if (
    typeof payload === "object" && payload !== null && !Array.isArray(payload) &&
    "data" in (payload as Record<string, unknown>) && "guide" in (payload as Record<string, unknown>)
  ) {
    return (payload as Record<string, unknown>).data;
  }
  return payload;
}

async function fetchRaw(): Promise<unknown> {
  const conn = await connectRobinhood({});
  try {
    const start = new Date(Date.now() - DAYS * 24 * 60 * 60 * 1000).toISOString();
    const res = (await conn.client.callTool({
      name: "get_equity_historicals",
      arguments: { symbols: [SYMBOL], start_time: start, interval: INTERVAL, bounds: "regular" },
    })) as { structuredContent?: unknown; content?: Array<{ type: string; text?: string }> };
    let data: unknown = res.structuredContent;
    if (data === undefined) {
      const text = res.content?.find((c) => c.type === "text")?.text;
      data = text ? JSON.parse(text) : null;
    }
    return unwrap(data);
  } finally {
    await conn.close();
  }
}

async function loadBars(): Promise<Bar[]> {
  let raw = REFRESH ? undefined : loadRawBars(CACHE);
  if (!raw) {
    console.log(`Fetching ${DAYS}d of ${SYMBOL} ${INTERVAL} bars from Robinhood...`);
    raw = await fetchRaw();
    saveRawBars(CACHE, raw);
    console.log(`Cached -> ${CACHE}`);
  } else {
    console.log(`Loaded cached bars <- ${CACHE}`);
  }
  return parseHistoricals(raw, SYMBOL);
}

const pct = (bps: bigint): string => `${(Number(bps) / 100).toFixed(2)}%`;
/** formatCents rejects negatives; carry the sign ourselves for P&L display. */
const money = (cents: bigint): string => (cents < 0n ? `-$${formatCents(-cents)}` : `$${formatCents(cents)}`);

function printResult(label: string, res: BacktestResult): void {
  const pf = res.profitFactorBps < 0n ? "inf" : (Number(res.profitFactorBps) / 10000).toFixed(2);
  console.log(
    `${label.padEnd(30)} ` +
      `n=${String(res.count).padStart(4)}  ` +
      `win=${pct(res.winRateBps).padStart(7)}  ` +
      `exp/trade=${money(res.expectancyCents).padStart(8)}  ` +
      `total=${money(res.totalPnlCents).padStart(9)}  ` +
      `PF=${pf.padStart(5)}  ` +
      `maxDD=${money(res.maxDrawdownCents).padStart(8)}  ` +
      `[tp=${res.byReason.tp} stop=${res.byReason.stop} time=${res.byReason.time}]`,
  );
}

function makeConfig(entry: bigint, tp: bigint, stop: bigint): ScalperConfig {
  return {
    lookback: 20,
    entryThresholdBps: entry,
    takeProfitBps: tp,
    stopLossBps: stop,
    maxHoldBars: 6,
    allowShort: true,
  };
}

async function main(): Promise<void> {
  const bars = await loadBars();
  console.log(`Parsed ${bars.length} bars ` + (bars.length ? `(${new Date(bars[0]!.t).toISOString()} .. ${new Date(bars[bars.length - 1]!.t).toISOString()})` : ""));
  if (bars.length < 40) {
    console.error("Not enough bars to backtest.");
    process.exitCode = 1;
    return;
  }

  // Robinhood charges $0 commission, so the ONLY frictionless-truth test is
  // exactly zero cost: buy at price X, sell at price Y, keep every cent of Y-X.
  const shareCosts: CostModel = { perSideBps: 0n, feeCents: 0n };

  console.log(`\n=== Mean-reversion scalper on ${SYMBOL} ${INTERVAL} (FRICTIONLESS: $0 commission, $0 spread) ===`);
  const sweep: Array<[string, bigint, bigint, bigint]> = [
    ["entry15 tp15 stop20", 15n, 15n, 20n],
    ["entry15 tp10 stop15", 15n, 10n, 15n],
    ["entry20 tp15 stop20", 20n, 15n, 20n],
    ["entry25 tp20 stop25", 25n, 20n, 25n],
    ["entry15 tp20 stop10", 15n, 20n, 10n],
    ["entry10 tp10 stop12", 10n, 10n, 12n],
  ];
  for (const [label, entry, tp, stop] of sweep) {
    printResult(label, runBacktest(bars, { strategy: makeConfig(entry, tp, stop), costs: shareCosts }));
  }

  console.log(`\n=== Same sweep with OPTIONS bid/ask spread (NOT a fee — you buy at ask, sell at bid; 25bp/side) ===`);
  const optCosts: CostModel = { perSideBps: 25n, feeCents: 0n };
  for (const [label, entry, tp, stop] of sweep) {
    printResult(label, runBacktest(bars, { strategy: makeConfig(entry, tp, stop), costs: optCosts }));
  }

  console.log(
    "\nNote: Robinhood commission is $0 — the frictionless rows above take EVERY cent of\n" +
      "price movement. The only real 'cost' on options is the bid/ask spread: you buy at the\n" +
      "ask and sell at the bid, so a $2.50 option you can often only immediately resell at ~$2.40.\n" +
      "The 25bp/side rows model that reality. Prove the signal frictionless first, then survive spread.",
  );
}

main().catch((err) => {
  console.error("backtest failed:", err);
  process.exitCode = 1;
});
