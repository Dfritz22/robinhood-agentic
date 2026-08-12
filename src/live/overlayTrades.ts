/**
 * Overlay your REAL option fills onto a recorded tape (READ-ONLY, no orders).
 * Pulls filled option orders from the account, keeps the leg executions that
 * fall inside the recorded window, and lines each one up against the contract's
 * mark on the tape at that second — so you can see your entries/exits on the
 * actual price path and how your fill compared to the mid at that instant.
 *
 * Run:
 *   npx tsx src/live/overlayTrades.ts
 * Env:
 *   FILE=data/tape/SPY-2026-08-11.jsonl   (default: newest file in data/tape)
 *   ACCOUNT=5SQ82488                      (default: all accounts)
 *   SYMBOL=SPY
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { connectRobinhood } from "../mcp/connection.js";
import { fetchAllOptionOrders, parseLegExecutions, reconstructTrades, type LegExecution } from "../backtest/tradeHistory.js";
import { loadTape } from "./replayTape.js";
import type { TapeRow } from "./tape.js";
import { formatCents } from "../core/money.js";

const TAPE_DIR = "data/tape";
const SYMBOL = process.env.SYMBOL ?? "SPY";

function newestTape(): string {
  const files = readdirSync(TAPE_DIR).filter((f) => f.endsWith(".jsonl")).sort();
  const last = files.at(-1);
  if (!last) throw new Error(`no .jsonl tapes in ${TAPE_DIR}`);
  return join(TAPE_DIR, last);
}

const et = (ms: number): string =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(ms));

const money = (c: bigint): string => (c < 0n ? "-$" + formatCents(-c) : "$" + formatCents(c));
const dollars = (c: bigint): string => `$${(Number(c) / 100).toFixed(2)}`;

function markAt(row: TapeRow, strike: number, type: string): number | undefined {
  const o = row.opts.find((x) => x.strike === strike && x.type === type);
  if (!o) return undefined;
  const n = (s: string | undefined): number | undefined => (s === undefined ? undefined : Number(s));
  return n(o.mark) ?? n(o.last) ?? (n(o.bid) !== undefined && n(o.ask) !== undefined ? (n(o.bid)! + n(o.ask)!) / 2 : undefined);
}

function nearestRow(rows: TapeRow[], t: number): TapeRow {
  let best = rows[0]!;
  let bestDt = Math.abs(best.t - t);
  for (const r of rows) {
    const dt = Math.abs(r.t - t);
    if (dt < bestDt) {
      best = r;
      bestDt = dt;
    }
  }
  return best;
}

async function main(): Promise<void> {
  const path = process.env.FILE ?? newestTape();
  const rows = loadTape(path);
  if (rows.length === 0) throw new Error(`${path}: empty tape`);
  const winStart = rows[0]!.t;
  const winEnd = rows[rows.length - 1]!.t;
  console.log(`tape: ${path}`);
  console.log(`window: ${et(winStart)}–${et(winEnd)} ET\n`);

  const conn = await connectRobinhood({});
  try {
    const acc = (await callAccounts(conn.client)) as string[];
    const wanted = process.env.ACCOUNT ? [process.env.ACCOUNT] : acc;

    let execs: LegExecution[] = [];
    for (const a of wanted) {
      const orders = await fetchAllOptionOrders(conn.client, a, "filled");
      execs.push(...parseLegExecutions(orders, SYMBOL));
    }
    // Keep only fills inside the recorded window.
    const inWin = execs.filter((e) => e.t >= winStart - 2000 && e.t <= winEnd + 2000).sort((x, y) => x.t - y.t);

    if (inWin.length === 0) {
      console.log("No filled leg executions fall inside this tape's window.");
      const near = execs.filter((e) => Math.abs(e.t - winStart) < 6 * 3600_000).sort((x, y) => x.t - y.t);
      if (near.length) {
        console.log("Nearest fills today (outside window):");
        for (const e of near.slice(0, 12)) {
          console.log(`  ${et(e.t)} ${e.side.toUpperCase()} ${e.effect} ${Number(e.strike)}${e.optionType[0]!.toUpperCase()} @ ${dollars(e.priceCents)}`);
        }
      }
      return;
    }

    console.log(`Your fills inside the window (${inWin.length}), aligned to the tape:\n`);
    console.log("  time      side effect  contract   your fill   tape mark   diff");
    for (const e of inWin) {
      const strike = Number(e.strike);
      const label = `${strike}${e.optionType[0]!.toUpperCase()}`;
      const row = nearestRow(rows, e.t);
      const mark = markAt(row, strike, e.optionType);
      const fill = Number(e.priceCents) / 100;
      const markStr = mark === undefined ? "  n/a  " : `$${mark.toFixed(2)}`;
      const diff = mark === undefined ? "" : `${fill - mark >= 0 ? "+" : "-"}$${Math.abs(fill - mark).toFixed(2)}`;
      const alignDt = Math.round((row.t - e.t) / 1000);
      console.log(
        `  ${et(e.t)}  ${e.side.toUpperCase().padEnd(4)} ${e.effect.padEnd(6)} ${label.padEnd(9)}  $${fill.toFixed(2).padStart(6)}    ${markStr.padStart(7)}   ${diff}${alignDt ? ` (±${Math.abs(alignDt)}s)` : ""}`,
      );
    }

    // Round trips (FIFO-matched) with realized P&L.
    const trades = reconstructTrades(inWin);
    if (trades.length) {
      console.log(`\nReconstructed round trips (${trades.length}):`);
      for (const t of trades) {
        const label = `${Number(t.strike)}${t.optionType[0]!.toUpperCase()}`;
        console.log(
          `  ${label} ${t.direction}  ${et(t.entryT)} @ ${dollars(t.entryPriceCents)} -> ${et(t.exitT)} @ ${dollars(t.exitPriceCents)}` +
            `  hold ${(t.holdMs / 1000).toFixed(0)}s  pnl ${money(t.pnlCents)}${t.expiredWorthless ? " (expired)" : ""}`,
        );
      }
      const total = trades.reduce((s, t) => s + t.pnlCents, 0n);
      console.log(`  total realized: ${money(total)}`);
    }

    // Annotated mark path for each traded contract.
    const seen = new Set<string>();
    for (const e of inWin) {
      const key = `${e.strike}|${e.optionType}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const strike = Number(e.strike);
      const label = `${strike}${e.optionType[0]!.toUpperCase()}`;
      const fills = inWin.filter((x) => x.strike === e.strike && x.optionType === e.optionType);
      console.log(`\n${label} path (× = your fill):`);
      let nextLog = 0;
      for (const r of rows) {
        const mark = markAt(r, strike, e.optionType);
        if (mark === undefined) continue;
        const hit = fills.find((f) => Math.abs(f.t - r.t) <= 500);
        if (hit || r.t >= nextLog) {
          const tag = hit ? `  × ${hit.side.toUpperCase()} ${hit.effect} @ $${(Number(hit.priceCents) / 100).toFixed(2)}` : "";
          console.log(`  ${et(r.t)}  $${mark.toFixed(2)}${tag}`);
          if (!hit) nextLog = r.t + 60_000;
        }
      }
    }
  } finally {
    await conn.close();
  }
}

async function callAccounts(client: Awaited<ReturnType<typeof connectRobinhood>>["client"]): Promise<string[]> {
  const res = (await client.callTool({ name: "get_accounts", arguments: {} })) as {
    structuredContent?: unknown;
    content?: Array<{ type: string; text?: string }>;
  };
  let data: unknown = res.structuredContent;
  if (data === undefined) {
    const text = res.content?.find((c) => c.type === "text")?.text;
    data = text ? JSON.parse(text) : null;
  }
  const p = data as Record<string, unknown> | null;
  const unwrapped = p && "data" in p && "guide" in p ? (p.data as Record<string, unknown>) : (p as Record<string, unknown>);
  const arr = (unwrapped?.accounts ?? unwrapped?.results) as Record<string, unknown>[] | undefined;
  return (arr ?? []).map((a) => String(a.account_number));
}

main().catch((err) => {
  console.error("overlay failed:", err);
  process.exitCode = 1;
});
