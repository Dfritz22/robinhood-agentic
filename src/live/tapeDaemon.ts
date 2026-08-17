/**
 * Unattended multi-day tape-mining daemon (READ-ONLY, no orders). Launch once
 * and leave running: it records the near-ATM 0DTE SPY option chain + underlying
 * quote once per second during regular US market hours, every trading day, until
 * STOP_DATE (inclusive). Outside market hours it idles cheaply (no API calls);
 * each session writes its own dated JSONL file. The strike window re-centers as
 * SPY drifts, and the process survives transient errors and reconnects.
 *
 * Purpose: accumulate the by-the-second SPY + options dataset that no historical
 * feed provides, so a real intraday strategy can be built/backtested from it.
 *
 * Run (leave the machine on):
 *   npx tsx src/live/tapeDaemon.ts
 * Env:
 *   STOP_DATE=2026-08-31  SYMBOL=SPY  POLL_MS=1000  WINGS=4
 *   OPEN=09:30  CLOSE=16:00  RECENTER_MS=300000  DATA_DIR=data/tape
 *   HOLIDAYS=YYYY-MM-DD,YYYY-MM-DD  (comma-separated market holidays to skip)
 */

import { setMaxListeners } from "node:events";
import { connectRobinhood, type RobinhoodConnection } from "../mcp/connection.js";
import { etParts } from "../backtest/dayStructure.js";
import { seedSpot, resolveChain, fetchTick, appendRow } from "./tape.js";
import type { ContractRef } from "../backtest/optionData.js";

const STOP_DATE = process.env.STOP_DATE ?? "2026-08-31";
const SYMBOL = process.env.SYMBOL ?? "SPY";
const POLL_MS = process.env.POLL_MS ? Number(process.env.POLL_MS) : 1000;
const WINGS = process.env.WINGS ? Number(process.env.WINGS) : 4;
const OPEN = process.env.OPEN ?? "09:30";
const CLOSE = process.env.CLOSE ?? "16:00";
const RECENTER_MS = process.env.RECENTER_MS ? Number(process.env.RECENTER_MS) : 300_000;
// Recycle the MCP connection on this cadence during RTH: the SDK's HTTP transport
// leaks an abort listener per request onto a long-lived signal, so a fresh
// connection releases the accumulated listeners (and refreshes the auth token).
const RECYCLE_MS = process.env.RECYCLE_MS ? Number(process.env.RECYCLE_MS) : 1_800_000;
const DATA_DIR = process.env.DATA_DIR ?? "data/tape";
const HOLIDAYS = new Set((process.env.HOLIDAYS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const IDLE_MS = 30_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const wdFmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" });
const etWeekday = (ms: number): string => wdFmt.format(new Date(ms));
const stamp = (): string => {
  const { day, hm } = etParts(Date.now());
  return `${day} ${hm} ET`;
};

async function main(): Promise<void> {
  // The MCP SDK adds an abort listener per request to a shared signal; bound by
  // the periodic recycle below, but lift the cap so it never spams warnings.
  setMaxListeners(0);
  let conn: RobinhoodConnection = await connectRobinhood({});
  let stop = false;
  process.on("SIGINT", () => {
    console.log("\nSIGINT — shutting down after this tick.");
    stop = true;
  });

  console.log(`Tape daemon started. Recording ${SYMBOL} + 0DTE options through ${STOP_DATE} (inclusive).`);
  console.log(`Session window ${OPEN}-${CLOSE} ET, poll ${POLL_MS}ms, +/-${WINGS} strikes. Ctrl-C to stop.\n`);

  let currentDay = "";
  let outPath = "";
  let refs: ContractRef[] = [];
  let center = 0;
  let lastRecenter = 0;
  let dayPolls = 0;
  let dayErrors = 0;
  let consecErrors = 0;
  let lastHeartbeat = 0;
  let lastIdleLog = 0;
  let lastSpy: string | undefined;
  let sessionActive = false;
  let lastRecycle = Date.now();

  const reconnect = async (reason: string): Promise<void> => {
    console.log(`[${stamp()}] reconnecting (${reason})...`);
    try {
      await conn.close();
    } catch {
      /* ignore */
    }
    conn = await connectRobinhood({});
    refs = []; // force chain re-resolve on the new session
    consecErrors = 0;
    lastRecycle = Date.now();
    console.log(`[${stamp()}] reconnected.`);
  };

  while (!stop) {
    const now = Date.now();
    const { day, hm } = etParts(now);

    if (day > STOP_DATE) {
      console.log(`\nReached STOP_DATE ${STOP_DATE}. Done.`);
      break;
    }

    const isWeekend = etWeekday(now) === "Sat" || etWeekday(now) === "Sun";
    const inRTH = !isWeekend && !HOLIDAYS.has(day) && hm >= OPEN && hm < CLOSE;

    if (!inRTH) {
      if (sessionActive) {
        console.log(`[${stamp()}] session ${currentDay} closed — ${dayPolls} rows, ${dayErrors} errors -> ${outPath}`);
        sessionActive = false;
      }
      if (now - lastIdleLog >= 600_000) {
        const why = isWeekend ? "weekend" : HOLIDAYS.has(day) ? "holiday" : "outside session";
        console.log(`[${stamp()}] alive, idling (${why}). Recording resumes at ${OPEN} ET on the next trading day.`);
        lastIdleLog = now;
      }
      await sleep(IDLE_MS);
      continue;
    }

    // New trading session: roll file + force chain resolve.
    if (day !== currentDay) {
      currentDay = day;
      outPath = `${DATA_DIR}/${SYMBOL}-${day}.jsonl`;
      refs = [];
      dayPolls = 0;
      dayErrors = 0;
      lastHeartbeat = 0;
      sessionActive = true;
      console.log(`[${stamp()}] session start -> ${outPath}`);
    }

    // Resolve / re-center the strike window as SPY drifts.
    if (refs.length === 0 || now - lastRecenter >= RECENTER_MS) {
      try {
        const spot = await seedSpot(conn.client, SYMBOL);
        if (spot !== undefined) {
          const atm = Math.round(spot);
          if (refs.length === 0 || Math.abs(atm - center) >= 1) {
            refs = await resolveChain(conn.client, SYMBOL, day, atm, WINGS);
            center = atm;
            console.log(`[${stamp()}] centered on ${atm} (${refs.length} contracts), SPY ~$${spot.toFixed(2)}`);
          }
        }
        lastRecenter = now;
      } catch (err) {
        consecErrors++;
        if (consecErrors % 30 === 0) await reconnect(`${consecErrors} consecutive errors`);
        await sleep(Math.min(15_000, POLL_MS * consecErrors));
        continue;
      }
    }

    // Record one synchronized snapshot.
    const tickStart = Date.now();
    try {
      const row = await fetchTick(conn.client, SYMBOL, refs);
      appendRow(outPath, row);
      dayPolls++;
      lastSpy = row.spy?.last ?? lastSpy;
      consecErrors = 0;
    } catch (err) {
      dayErrors++;
      consecErrors++;
      if (consecErrors === 5) console.error(`[${stamp()}] poll error: ${(err as Error).message}`);
      if (consecErrors % 30 === 0) await reconnect(`${consecErrors} consecutive errors`);
      await sleep(Math.min(15_000, POLL_MS * consecErrors));
      continue;
    }

    if (tickStart - lastHeartbeat >= 60_000) {
      console.log(`[${stamp()}] ${dayPolls} rows, ${dayErrors} errors, SPY $${lastSpy ?? "?"}, center ${center}`);
      lastHeartbeat = tickStart;
    }

    // Periodically recycle the connection to release leaked SDK abort listeners.
    if (Date.now() - lastRecycle >= RECYCLE_MS) {
      await reconnect("scheduled recycle");
    }

    const elapsed = Date.now() - tickStart;
    if (elapsed < POLL_MS) await sleep(POLL_MS - elapsed);
  }

  await conn.close();
}

main().catch((err) => {
  console.error("daemon failed:", err);
  process.exitCode = 1;
});
