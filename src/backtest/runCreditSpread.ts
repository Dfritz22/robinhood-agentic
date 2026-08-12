/**
 * Backtest a mechanical, defined-risk, theta-POSITIVE SPY strategy on REAL
 * option data: each expiration day, sell a 0DTE iron condor (short strikes a few
 * dollars OTM, long wings capping risk), entered at ~10:00 ET, held to the close.
 *
 * Every leg's entry premium is a REAL traded option price (get_option_historicals
 * on the expired contract); settlement is SPY's REAL closing price that day. No
 * model prices, no direction prediction — the whole point is to see whether
 * harvesting theta with capped risk has the structural edge that BUYING premium
 * lacked. Read-only: places NO orders.
 *
 * Run:           npx tsx src/backtest/runCreditSpread.ts
 * Tune:          EXPIRATIONS=15 OFFSET=2 WIDTH=2 ENTRY=10:00 CONTRACTS=1 npx tsx src/backtest/runCreditSpread.ts
 * SPY bars come from the 30-minute cache written by runDayStructure.ts.
 */

import { connectRobinhood } from "../mcp/connection.js";
import { formatCents } from "../core/money.js";
import { loadRawBars, parseHistoricals, type Bar } from "./bars.js";
import { groupByDay, etParts } from "./dayStructure.js";
import { resolveContract, fetchContractBars } from "./optionData.js";
import { settleSpread, netCreditCents, type SpreadLeg, type SpreadTrade } from "./creditSpread.js";

const SYMBOL = "SPY";
const SPY_CACHE = process.env.SPY_CACHE ?? "data/SPY-30minute-24mo.json";
const EXPIRATIONS = Number(process.env.EXPIRATIONS ?? 15);
const OFFSET = Number(process.env.OFFSET ?? 2); // dollars OTM for the short strikes
const WIDTH = Number(process.env.WIDTH ?? 2); // dollars from short to long wing
const ENTRY_HM = process.env.ENTRY ?? "10:00";
const CONTRACTS = Number(process.env.CONTRACTS ?? 1);

const money = (c: bigint): string => (c < 0n ? `-$${formatCents(-c)}` : `$${formatCents(c)}`);

interface DayMarks {
  day: string;
  entryT: number;
  spotCents: bigint;
  settleCents: bigint;
}

/** From the SPY 30-min cache, sample N days EVENLY across the full history
 * (so a single trend can't dominate) that have an entry bar + a close. */
function pickDays(bars: Bar[]): DayMarks[] {
  const all: DayMarks[] = [];
  for (const [day, dayBars] of groupByDay(bars)) {
    const entry = dayBars.find((b) => etParts(b.t).hm === ENTRY_HM);
    const last = dayBars[dayBars.length - 1];
    if (!entry || !last) continue;
    all.push({ day, entryT: entry.t, spotCents: entry.close, settleCents: last.close });
  }
  all.sort((a, b) => a.entryT - b.entryT); // oldest first
  if (all.length <= EXPIRATIONS) return all;
  const step = (all.length - 1) / (EXPIRATIONS - 1);
  const out: DayMarks[] = [];
  for (let i = 0; i < EXPIRATIONS; i++) out.push(all[Math.round(i * step)]!);
  return out;
}

/** Pick the entry premium: the contract bar at/just after the entry instant. */
function entryPremium(bars: Bar[], entryT: number): bigint | undefined {
  const eligible = bars.filter((b) => b.t >= entryT).sort((a, b) => a.t - b.t);
  const bar = eligible[0] ?? bars[bars.length - 1];
  return bar?.close;
}

async function main(): Promise<void> {
  const raw = loadRawBars(SPY_CACHE);
  if (!raw) {
    console.error(`Missing SPY cache ${SPY_CACHE}. Run: npx tsx src/backtest/runDayStructure.ts first.`);
    process.exitCode = 1;
    return;
  }
  const spy = parseHistoricals(raw, SYMBOL);
  const days = pickDays(spy);
  console.log(
    `Testing ${days.length} SPY 0DTE iron condors — short +/-$${OFFSET} OTM, $${WIDTH} wings, ` +
      `entry ${ENTRY_HM} ET, ${CONTRACTS} contract(s), held to close.\n`,
  );

  const conn = await connectRobinhood({});
  const trades: SpreadTrade[] = [];
  const skipped: string[] = [];
  try {
    for (const d of days) {
      const spot = Math.round(Number(d.spotCents) / 100);
      const shortPut = spot - OFFSET;
      const longPut = spot - OFFSET - WIDTH;
      const shortCall = spot + OFFSET;
      const longCall = spot + OFFSET + WIDTH;
      const startISO = new Date(d.entryT - 60 * 60 * 1000).toISOString();
      const endISO = new Date(d.entryT + 8 * 60 * 60 * 1000).toISOString();

      const specs = [
        { side: "short" as const, type: "put" as const, strike: shortPut },
        { side: "long" as const, type: "put" as const, strike: longPut },
        { side: "short" as const, type: "call" as const, strike: shortCall },
        { side: "long" as const, type: "call" as const, strike: longCall },
      ];

      const legs: SpreadLeg[] = [];
      let ok = true;
      for (const s of specs) {
        const ref = await resolveContract(conn.client, {
          underlying: SYMBOL,
          expiration: d.day,
          strike: s.strike,
          type: s.type,
          state: "expired",
        });
        if (!ref) {
          ok = false;
          break;
        }
        const bars = await fetchContractBars(conn.client, ref.id, startISO, endISO, "5minute");
        const prem = entryPremium(bars, d.entryT);
        if (prem === undefined) {
          ok = false;
          break;
        }
        legs.push({ side: s.side, type: s.type, strikeCents: BigInt(s.strike) * 100n, entryPremiumCents: prem });
      }
      if (!ok || legs.length !== 4) {
        skipped.push(d.day);
        continue;
      }
      // Reject impossible data: a real condor's net credit is strictly between
      // $0 and the wing width. Anything else is a stale/missing far-wing print.
      const credit = netCreditCents(legs);
      const widthCents = BigInt(WIDTH) * 100n;
      if (credit <= 0n || credit >= widthCents) {
        skipped.push(`${d.day}(credit ${money(credit * 100n)})`);
        continue;
      }
      const trade = settleSpread(legs, d.settleCents, {
        label: d.day,
        entryT: d.entryT,
        expiration: d.day,
        contracts: CONTRACTS,
      });
      trades.push(trade);
      console.log(
        `  ${d.day}  spot ${money(d.spotCents)} settle ${money(d.settleCents)}  ` +
          `credit ${money(trade.netCreditCents * 100n)} risk ${money(trade.maxLossCents)}  ` +
          `=> ${trade.win ? "WIN " : "LOSS"} ${money(trade.pnlCents)}`,
      );
    }
  } finally {
    await conn.close();
  }

  if (trades.length === 0) {
    console.log("\nNo trades reconstructed (data gaps). Skipped:", skipped.join(", "));
    return;
  }

  const wins = trades.filter((t) => t.win).length;
  const total = trades.reduce((s, t) => s + t.pnlCents, 0n);
  const grossWin = trades.filter((t) => t.pnlCents > 0n).reduce((s, t) => s + t.pnlCents, 0n);
  const grossLoss = trades.filter((t) => t.pnlCents < 0n).reduce((s, t) => s + t.pnlCents, 0n);
  const avgCredit = trades.reduce((s, t) => s + t.netCreditCents * 100n, 0n) / BigInt(trades.length);
  const avgRisk = trades.reduce((s, t) => s + t.maxLossCents, 0n) / BigInt(trades.length);
  const worst = trades.reduce((m, t) => (t.pnlCents < m ? t.pnlCents : m), 0n);

  console.log("\n================ 0DTE IRON CONDOR — REAL SPY OPTIONS ================");
  console.log(`condors            : ${trades.length}  (skipped ${skipped.length} for data gaps)`);
  console.log(`win rate           : ${((wins / trades.length) * 100).toFixed(1)}%`);
  console.log(`total P&L          : ${money(total)}`);
  console.log(`expectancy / trade : ${money(total / BigInt(trades.length))}`);
  console.log(`avg credit taken   : ${money(avgCredit)}`);
  console.log(`avg defined risk   : ${money(avgRisk)}`);
  console.log(`worst single loss  : ${money(worst)}`);
  console.log(`profit factor      : ${grossLoss !== 0n ? (Number(grossWin) / Number(-grossLoss)).toFixed(2) : "inf"}`);
  console.log("\nNOTE: entry premiums are real TRADED prices (no bid/ask spread modeled);");
  console.log("real fills sell a touch worse, so treat expectancy as an optimistic ceiling.");
}

main().catch((err) => {
  console.error("credit-spread backtest failed:", err);
  process.exitCode = 1;
});
