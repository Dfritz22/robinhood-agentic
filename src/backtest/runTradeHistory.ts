/**
 * Pull real filled SPY option orders and report the ACTUAL trade record:
 * win rate, average win vs average loss (R), holding times, per-day win rate,
 * and the biggest losers — to test the claim "win rate never below 50%, losses
 * came only from oversizing / not cutting". Read-only; places NO orders.
 *
 * Run: npx tsx src/backtest/runTradeHistory.ts
 * Env: ACCOUNT (default 5SQ82488), SYMBOL (default SPY), MAXPAGES (default 100).
 */

import { connectRobinhood } from "../mcp/connection.js";
import { formatCents } from "../core/money.js";
import {
  fetchAllOptionOrders,
  parseLegExecutions,
  reconstructTrades,
  type RealTrade,
} from "./tradeHistory.js";

function money(c: bigint): string {
  return c < 0n ? `-$${formatCents(-c)}` : `$${formatCents(c)}`;
}

function dayKey(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}

function fmtDuration(ms: number): string {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

function report(trades: RealTrade[]): void {
  const n = trades.length;
  if (n === 0) {
    console.log("No realized round-trip trades reconstructed.");
    return;
  }
  const wins = trades.filter((t) => t.pnlCents > 0n);
  const losses = trades.filter((t) => t.pnlCents < 0n);
  const scratches = n - wins.length - losses.length;
  const total = trades.reduce((s, t) => s + t.pnlCents, 0n);
  const grossWin = wins.reduce((s, t) => s + t.pnlCents, 0n);
  const grossLoss = losses.reduce((s, t) => s + t.pnlCents, 0n); // negative
  const avgWin = wins.length ? grossWin / BigInt(wins.length) : 0n;
  const avgLoss = losses.length ? grossLoss / BigInt(losses.length) : 0n;
  const expectancy = total / BigInt(n);
  const holdAvg = trades.reduce((s, t) => s + t.holdMs, 0) / n;

  console.log("\n================ REAL SPY OPTION TRADE RECORD ================");
  console.log(`round trips        : ${n}  (wins ${wins.length}, losses ${losses.length}, scratch ${scratches})`);
  console.log(`win rate           : ${((wins.length / n) * 100).toFixed(1)}%`);
  console.log(`total realized P&L : ${money(total)}`);
  console.log(`expectancy / trade : ${money(expectancy)}`);
  console.log(`avg win            : ${money(avgWin)}`);
  console.log(`avg loss           : ${money(avgLoss)}`);
  const rr = avgLoss !== 0n ? Number(avgWin) / Number(-avgLoss) : Infinity;
  console.log(`win/loss size (R)  : ${rr.toFixed(2)}  (avg win / avg loss)`);
  console.log(`profit factor      : ${grossLoss !== 0n ? (Number(grossWin) / Number(-grossLoss)).toFixed(2) : "inf"}`);
  console.log(`avg hold           : ${fmtDuration(holdAvg)}`);
  console.log(`expired worthless  : ${trades.filter((t) => t.expiredWorthless).length}`);

  // Per-day win rate — tests the "never a losing day under 50%" claim.
  const byDay = new Map<string, RealTrade[]>();
  for (const t of trades) {
    const k = dayKey(t.entryT);
    (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(t);
  }
  const days = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  let daysBelow50 = 0;
  let losingDays = 0;
  for (const [, ts] of days) {
    const w = ts.filter((t) => t.pnlCents > 0n).length;
    const wr = w / ts.length;
    const pnl = ts.reduce((s, t) => s + t.pnlCents, 0n);
    if (wr < 0.5) daysBelow50++;
    if (pnl < 0n) losingDays++;
  }
  console.log("\n---- per-day ----");
  console.log(`trading days       : ${days.length}`);
  console.log(`days win rate <50% : ${daysBelow50}`);
  console.log(`losing days (P&L<0): ${losingDays}`);

  // Concentration: did a few big losers do the damage?
  const sorted = [...trades].sort((a, b) => Number(a.pnlCents - b.pnlCents));
  console.log("\n---- 8 biggest losers ----");
  for (const t of sorted.slice(0, 8)) {
    console.log(
      `  ${money(t.pnlCents).padStart(10)}  ${t.optionType.padEnd(4)} ${t.strike} exp ${t.expiration} ` +
        `qty ${t.qty} ${money(t.entryPriceCents)}->${money(t.exitPriceCents)} hold ${fmtDuration(t.holdMs)}` +
        (t.expiredWorthless ? " [expired]" : ""),
    );
  }
  const worst5 = sorted.slice(0, 5).reduce((s, t) => s + t.pnlCents, 0n);
  console.log(`\nsum of 5 worst losers: ${money(worst5)}  (vs total ${money(total)})`);
  if (total !== 0n) {
    console.log(
      `→ removing the 5 worst trades would change total to ${money(total - worst5)}`,
    );
  }
}

async function main(): Promise<void> {
  const account = process.env.ACCOUNT ?? "5SQ82488";
  const symbol = process.env.SYMBOL ?? "SPY";
  const maxPages = Number(process.env.MAXPAGES ?? "100");

  const conn = await connectRobinhood({});
  try {
    console.log(`Fetching filled option orders for account ${account} ...`);
    const orders = await fetchAllOptionOrders(conn.client, account, "filled", maxPages);
    console.log(`fetched ${orders.length} filled option orders`);
    const execs = parseLegExecutions(orders, symbol);
    console.log(`parsed ${execs.length} ${symbol} leg executions`);
    const trades = reconstructTrades(execs);
    report(trades);
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error("trade history analysis failed:", err);
  process.exitCode = 1;
});
