/**
 * Fetch real SPY 30-minute bars over a long window and test the user's
 * trend-continuation intuition (see dayStructure.ts). Read-only; NO orders.
 *
 * Pulls in <=6-month chunks (30minute bars stay under the per-call cap), merges,
 * caches, then reports the continuation edge across a sweep of decision/exit
 * times and morning-move thresholds. A hit rate and follow-expectancy well above
 * 50% / 0 bps would mean the edge is real; ~50% / ~0 means it is not.
 *
 * Run:            npx tsx src/backtest/runDayStructure.ts
 * Force refetch:  REFRESH=YES npx tsx src/backtest/runDayStructure.ts
 * Tune window:    MONTHS=24 npx tsx src/backtest/runDayStructure.ts
 */

import { connectRobinhood } from "../mcp/connection.js";
import { parseHistoricals, saveRawBars, loadRawBars, type Bar } from "./bars.js";
import { buildDayRecords, summarizeDayStructure, type DayStructureStats } from "./dayStructure.js";

const SYMBOL = "SPY";
const INTERVAL = "30minute";
const MONTHS = Number(process.env.MONTHS ?? 24);
const CACHE = process.env.CACHE ?? `data/${SYMBOL}-${INTERVAL}-${MONTHS}mo.json`;
const REFRESH = process.env.REFRESH === "YES";
const CHUNK_MONTHS = 6;

function unwrap(payload: unknown): unknown {
  const p = payload as Record<string, unknown> | null;
  if (p && typeof p === "object" && !Array.isArray(p) && "data" in p && "guide" in p) return p.data;
  return payload;
}

function monthsAgo(n: number): Date {
  const d = new Date();
  d.setMonth(d.getMonth() - n);
  return d;
}

async function fetchChunk(
  client: Awaited<ReturnType<typeof connectRobinhood>>["client"],
  startISO: string,
  endISO: string,
): Promise<Bar[]> {
  const res = (await client.callTool({
    name: "get_equity_historicals",
    arguments: { symbols: [SYMBOL], start_time: startISO, end_time: endISO, interval: INTERVAL, bounds: "regular" },
  })) as { structuredContent?: unknown; content?: Array<{ type: string; text?: string }> };
  let data: unknown = res.structuredContent;
  if (data === undefined) {
    const text = res.content?.find((c) => c.type === "text")?.text;
    data = text ? JSON.parse(text) : null;
  }
  return parseHistoricals(unwrap(data), SYMBOL);
}

async function fetchAll(): Promise<Bar[]> {
  const conn = await connectRobinhood({});
  try {
    const merged = new Map<number, Bar>();
    for (let start = MONTHS; start > 0; start -= CHUNK_MONTHS) {
      const end = Math.max(0, start - CHUNK_MONTHS);
      const startISO = monthsAgo(start).toISOString();
      const endISO = monthsAgo(end).toISOString();
      console.log(`  fetching ${startISO.slice(0, 10)} .. ${endISO.slice(0, 10)} ...`);
      const bars = await fetchChunk(conn.client, startISO, endISO);
      for (const b of bars) merged.set(b.t, b);
    }
    return [...merged.values()].sort((a, b) => a.t - b.t);
  } finally {
    await conn.close();
  }
}

/** Cache as a pseudo-historicals payload so parseHistoricals can reload it. */
function toRaw(bars: Bar[]): unknown {
  return {
    results: [
      {
        symbol: SYMBOL,
        bars: bars.map((b) => ({
          begins_at: new Date(b.t).toISOString(),
          open_price: (Number(b.open) / 100).toFixed(4),
          high_price: (Number(b.high) / 100).toFixed(4),
          low_price: (Number(b.low) / 100).toFixed(4),
          close_price: (Number(b.close) / 100).toFixed(4),
          volume: b.volume,
        })),
      },
    ],
  };
}

async function loadBars(): Promise<Bar[]> {
  const cached = REFRESH ? undefined : loadRawBars(CACHE);
  if (cached) {
    console.log(`Loaded cached bars <- ${CACHE}`);
    return parseHistoricals(cached, SYMBOL);
  }
  console.log(`Fetching ${MONTHS}mo of ${SYMBOL} ${INTERVAL} bars (in ${CHUNK_MONTHS}mo chunks)...`);
  const bars = await fetchAll();
  saveRawBars(CACHE, toRaw(bars));
  console.log(`Cached -> ${CACHE}  (${bars.length} bars)`);
  return bars;
}

const pctBps = (bps: bigint): string => `${(Number(bps) / 100).toFixed(2)}%`;

function printStats(label: string, s: DayStructureStats): void {
  console.log(
    `${label.padEnd(30)} ` +
      `days=${String(s.qualifying).padStart(4)}/${s.days}  ` +
      `hit=${pctBps(s.hitRateBps).padStart(7)}  ` +
      `followWin=${pctBps(s.followWinRateBps).padStart(7)}  ` +
      `avgFollow=${pctBps(s.avgFollowBps).padStart(7)}  ` +
      `toClose=${pctBps(s.avgFollowCloseBps).padStart(7)}  ` +
      `avgAM=${pctBps(s.avgMorningBps).padStart(7)}`,
  );
}

async function main(): Promise<void> {
  const bars = await loadBars();
  console.log(`Total bars: ${bars.length}`);

  console.log("\n=== Trend-continuation edge (does morning direction predict afternoon?) ===");
  console.log("hit = P(afternoon sign == morning sign); avgFollow = avg return trading WITH the morning\n");

  // Sweep decision time (when direction is 'set') x exit time, plus morning-move filters.
  const decisionTimes = ["10:30", "11:00", "11:30", "12:00"];
  const exitTimes = ["13:00", "14:00", "15:00"];
  const thresholds: bigint[] = [0n, 15n, 30n, 50n]; // min |morning move| in bps

  for (const dec of decisionTimes) {
    for (const exit of exitTimes) {
      const records = buildDayRecords(bars, { decisionHM: dec, exitHM: exit });
      for (const thr of thresholds) {
        const s = summarizeDayStructure(records, thr);
        if (s.qualifying === 0) continue;
        printStats(`dec ${dec} -> exit ${exit}  |AM|>=${String(thr).padStart(2)}bp`, s);
      }
      console.log("");
    }
  }
}

main().catch((err) => {
  console.error("day-structure test failed:", err);
  process.exitCode = 1;
});
