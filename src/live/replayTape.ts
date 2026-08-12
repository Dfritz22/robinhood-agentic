/**
 * Read-only inspector/replay for a recorded tape (data/tape/SYMBOL-DATE.jsonl).
 * Reports coverage + gaps, the SPY path, and the price path of any contracts you
 * name — e.g. the exact strikes you traded — so you can see what was actually on
 * the table second by second. This is the seed of the post-collection backtest
 * harness; it does no trading and touches no network.
 *
 * Run:
 *   npx tsx src/live/replayTape.ts
 * Env:
 *   FILE=data/tape/SPY-2026-08-11.jsonl   (default: newest file in data/tape)
 *   CONTRACTS=775c,772p                   (strikes to trace; c=call p=put)
 *   STEP=60                               (downsample seconds for the traces)
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { TapeRow } from "./tape.js";

const TAPE_DIR = "data/tape";

function newestTape(): string {
  const files = readdirSync(TAPE_DIR)
    .filter((f) => f.endsWith(".jsonl"))
    .sort();
  const last = files.at(-1);
  if (!last) throw new Error(`no .jsonl tapes in ${TAPE_DIR}`);
  return join(TAPE_DIR, last);
}

export function loadTape(path: string): TapeRow[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as TapeRow);
}

const n = (s: string | undefined): number | undefined => (s === undefined ? undefined : Number(s));
const et = (ms: number): string =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(ms));

interface ContractKey {
  strike: number;
  type: "call" | "put";
}

function parseContracts(spec: string): ContractKey[] {
  return spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((tok) => {
      const m = /^(\d+(?:\.\d+)?)([cp])$/i.exec(tok);
      if (!m) throw new Error(`bad contract token "${tok}" (want e.g. 775c or 772p)`);
      return { strike: Number(m[1]), type: m[2]!.toLowerCase() === "c" ? "call" : "put" };
    });
}

function markOf(row: TapeRow, key: ContractKey): number | undefined {
  const o = row.opts.find((x) => x.strike === key.strike && x.type === key.type);
  if (!o) return undefined;
  return n(o.mark) ?? n(o.last) ?? (n(o.bid) !== undefined && n(o.ask) !== undefined ? (n(o.bid)! + n(o.ask)!) / 2 : undefined);
}

function main(): void {
  const path = process.env.FILE ?? newestTape();
  const step = process.env.STEP ? Number(process.env.STEP) : 60;
  const contracts = parseContracts(process.env.CONTRACTS ?? "");
  const rows = loadTape(path);
  if (rows.length === 0) {
    console.log(`${path}: empty`);
    return;
  }

  const first = rows[0]!;
  const last = rows[rows.length - 1]!;
  const spans = (last.t - first.t) / 1000;

  // Coverage + gaps (recorder polls ~1/s; flag holes > 2s).
  let gaps = 0;
  let gapSecs = 0;
  for (let i = 1; i < rows.length; i++) {
    const dt = (rows[i]!.t - rows[i - 1]!.t) / 1000;
    if (dt > 2) {
      gaps++;
      gapSecs += dt;
    }
  }

  const spy = rows.map((r) => n(r.spy?.last)).filter((x): x is number => x !== undefined);
  const spyHi = Math.max(...spy);
  const spyLo = Math.min(...spy);

  console.log(`tape: ${path}`);
  console.log(`rows: ${rows.length}  span: ${et(first.t)}–${et(last.t)} ET (${spans.toFixed(0)}s)`);
  console.log(`coverage: ${((rows.length / (spans + 1)) * 100).toFixed(0)}% of 1/s  gaps>2s: ${gaps} (${gapSecs.toFixed(0)}s missing)`);
  console.log(`SPY: open ${spy[0]?.toFixed(2)}  high ${spyHi.toFixed(2)}  low ${spyLo.toFixed(2)}  last ${spy.at(-1)?.toFixed(2)}  range ${(spyHi - spyLo).toFixed(2)}`);

  for (const key of contracts) {
    const label = `${key.strike}${key.type === "call" ? "C" : "P"}`;
    const series: { t: number; mark: number }[] = [];
    for (const r of rows) {
      const m = markOf(r, key);
      if (m !== undefined) series.push({ t: r.t, mark: m });
    }
    if (series.length === 0) {
      console.log(`\n${label}: not on tape`);
      continue;
    }
    const marks = series.map((s) => s.mark);
    const hi = Math.max(...marks);
    const lo = Math.min(...marks);
    const open = marks[0]!;
    console.log(`\n${label}: open $${open.toFixed(2)}  high $${hi.toFixed(2)}  low $${lo.toFixed(2)}  last $${marks.at(-1)!.toFixed(2)}`);
    console.log(`  peak move from open: +$${(hi - open).toFixed(2)} (${(((hi - open) / open) * 100).toFixed(0)}%)  worst: -$${(open - lo).toFixed(2)}`);
    let nextLog = 0;
    for (const s of series) {
      if (s.t >= nextLog) {
        console.log(`  ${et(s.t)}  $${s.mark.toFixed(2)}`);
        nextLog = s.t + step * 1000;
      }
    }
  }
}

main();
