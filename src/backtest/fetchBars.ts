/**
 * Generic real-bar fetcher/cacher for backtests. Pulls one symbol at a chosen
 * interval/range via get_equity_historicals and caches the raw payload so the
 * offline screeners can reload it. Verifies the series isn't a constant/backfill
 * placeholder (intraday intervals only retain ~6-12 months; older ranges come
 * back synthetic) and warns if a long constant run is detected. Read-only.
 *
 * Run:  INTERVAL=day YEARS=10 npx tsx src/backtest/fetchBars.ts
 *       INTERVAL=hour MONTHS=6 npx tsx src/backtest/fetchBars.ts
 */

import { connectRobinhood } from "../mcp/connection.js";
import { parseHistoricals, saveRawBars, type Bar } from "./bars.js";

const SYMBOL = process.env.SYMBOL ?? "SPY";
const INTERVAL = process.env.INTERVAL ?? "day";
const YEARS = process.env.YEARS ? Number(process.env.YEARS) : undefined;
const MONTHS = process.env.MONTHS ? Number(process.env.MONTHS) : undefined;
const CACHE = process.env.CACHE ?? `data/${SYMBOL}-${INTERVAL}.json`;

function unwrap(payload: unknown): unknown {
  const p = payload as Record<string, unknown> | null;
  if (p && typeof p === "object" && !Array.isArray(p) && "data" in p && "guide" in p) return p.data;
  return payload;
}

function startISO(): string {
  const d = new Date();
  if (MONTHS) d.setMonth(d.getMonth() - MONTHS);
  else d.setFullYear(d.getFullYear() - (YEARS ?? 10));
  return d.toISOString();
}

function longestConstRun(bars: Bar[]): number {
  let run = 1;
  let max = 1;
  for (let i = 1; i < bars.length; i++) {
    if (bars[i]!.close === bars[i - 1]!.close) {
      run++;
      if (run > max) max = run;
    } else run = 1;
  }
  return bars.length ? max : 0;
}

/** Index where the leading constant (synthetic backfill) block ends — i.e. the first REAL bar. */
function realStartIndex(bars: Bar[]): number {
  let i = 1;
  while (i < bars.length && bars[i]!.close === bars[0]!.close) i++;
  // if the whole leading block was one value, real data begins at that break
  return i >= bars.length ? bars.length : i;
}

async function main(): Promise<void> {
  const conn = await connectRobinhood({});
  try {
    const start = startISO();
    console.log(`Fetching ${SYMBOL} ${INTERVAL} bars since ${start.slice(0, 10)} ...`);
    const res = (await conn.client.callTool({
      name: "get_equity_historicals",
      arguments: { symbols: [SYMBOL], start_time: start, interval: INTERVAL, bounds: "regular" },
    })) as { structuredContent?: unknown; content?: Array<{ type: string; text?: string }> };
    let data: unknown = res.structuredContent;
    if (data === undefined) {
      const text = res.content?.find((c) => c.type === "text")?.text;
      data = text ? JSON.parse(text) : null;
    }
    const raw = unwrap(data);
    const bars = parseHistoricals(raw, SYMBOL);
    const constRun = longestConstRun(bars);
    saveRawBars(CACHE, raw);
    console.log(`Cached ${bars.length} bars -> ${CACHE}`);
    if (bars.length) {
      console.log(`  range: ${new Date(bars[0]!.t).toISOString().slice(0, 10)} .. ${new Date(bars[bars.length - 1]!.t).toISOString().slice(0, 10)}`);
      console.log(`  longest constant-close run: ${constRun}${constRun > 20 ? "  <-- WARNING: likely synthetic backfill" : "  (clean)"}`);
      const rs = realStartIndex(bars);
      const realBars = bars.length - rs;
      console.log(`  REAL data begins at bar ${rs} = ${new Date(bars[rs === bars.length ? 0 : rs]!.t).toISOString().slice(0, 16)} (${realBars} real bars, ${bars.length - realBars} synthetic)`);
    }
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error("fetch failed:", err);
  process.exitCode = 1;
});
