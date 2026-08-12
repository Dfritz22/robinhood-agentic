/**
 * Live second-level tape recorder (READ-ONLY, no orders). One-shot: records the
 * near-ATM 0DTE SPY option chain + underlying quote once per second for a single
 * session until Ctrl-C or DURATION_MS. For unattended multi-day data mining use
 * tapeDaemon.ts instead. Shared polling/parsing lives in tape.ts.
 *
 * Run (during market hours):
 *   npx tsx src/live/tapeRecorder.ts
 * Env:
 *   SYMBOL=SPY  POLL_MS=1000  WINGS=2  DURATION_MS=<optional auto-stop>
 *   EXPIRATION=YYYY-MM-DD (override the 0DTE date)  OUT=<path>  NO_OPTIONS=1
 */

import { connectRobinhood } from "../mcp/connection.js";
import { etParts } from "../backtest/dayStructure.js";
import { seedSpot, resolveChain, fetchTick, appendRow } from "./tape.js";
import type { ContractRef } from "../backtest/optionData.js";

const SYMBOL = process.env.SYMBOL ?? "SPY";
const POLL_MS = process.env.POLL_MS ? Number(process.env.POLL_MS) : 1000;
const WINGS = process.env.WINGS ? Number(process.env.WINGS) : 2;
const DURATION_MS = process.env.DURATION_MS ? Number(process.env.DURATION_MS) : undefined;
const RECORD_OPTIONS = process.env.NO_OPTIONS !== "1";
const todayET = etParts(Date.now()).day;
const EXPIRATION = process.env.EXPIRATION ?? todayET;
const OUT = process.env.OUT ?? `data/tape-${SYMBOL}-${todayET}.jsonl`;

async function main(): Promise<void> {
  const conn = await connectRobinhood({});
  let stop = false;
  process.on("SIGINT", () => {
    stop = true;
  });

  try {
    const spot = await seedSpot(conn.client, SYMBOL);
    if (spot === undefined) {
      console.error(`Could not get an initial ${SYMBOL} quote — market closed or no data. Aborting.`);
      return;
    }
    const atm = Math.round(spot);
    console.log(`${SYMBOL} spot ~$${spot.toFixed(2)}, ATM strike ${atm}, 0DTE expiration ${EXPIRATION}.`);

    let refs: ContractRef[] = [];
    if (RECORD_OPTIONS) {
      refs = await resolveChain(conn.client, SYMBOL, EXPIRATION, atm, WINGS);
      console.log(`Resolved ${refs.length} option contracts (${WINGS * 2 + 1} strikes x call/put).`);
      if (refs.length === 0) console.log(`  (no active 0DTE contracts for ${EXPIRATION} — recording ${SYMBOL} only)`);
    }

    console.log(`Recording to ${OUT} every ${POLL_MS}ms. Ctrl-C to stop.\n`);
    const startedAt = Date.now();
    let polls = 0;
    let errors = 0;
    let lastStat = startedAt;
    let lastSpy: string | undefined;

    while (!stop) {
      const tickStart = Date.now();
      try {
        const row = await fetchTick(conn.client, SYMBOL, refs);
        lastSpy = row.spy?.last ?? lastSpy;
        appendRow(OUT, row);
        polls++;
      } catch (err) {
        errors++;
        if (errors <= 3) console.error(`poll error: ${(err as Error).message}`);
      }

      if (tickStart - lastStat >= 30_000) {
        const secs = ((tickStart - startedAt) / 1000).toFixed(0);
        console.log(`[${secs}s] ${polls} polls, ${errors} errors, last SPY $${lastSpy ?? "?"}`);
        lastStat = tickStart;
      }
      if (DURATION_MS && Date.now() - startedAt >= DURATION_MS) break;
      const elapsed = Date.now() - tickStart;
      if (elapsed < POLL_MS) await new Promise((r) => setTimeout(r, POLL_MS - elapsed));
    }
    console.log(`\nStopped. ${polls} rows written to ${OUT} (${errors} errors).`);
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error("recorder failed:", err);
  process.exitCode = 1;
});
