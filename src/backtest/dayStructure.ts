/**
 * Day-structure edge test for the user's stated intuition:
 *   "after ~10:30 central (11:30 ET) the day usually trends the way it's going
 *    until at least 1 (14:00 ET)."
 *
 * This is a PURE predictive-power check — the same honest gate that (correctly)
 * killed mean-reversion. It asks one question on real SPY bars: does the sign of
 * the MORNING move (open -> decision time) predict the sign of the AFTERNOON move
 * (decision time -> exit time)? If yes, a trend-CONTINUATION rule has a real edge
 * (the opposite of the fading we already disproved). No orders, no trade
 * mechanics yet — just measure the edge before building anything on it.
 */

import type { Bar } from "./bars.js";

export interface DayRecord {
  day: string; // ET calendar day
  openC: bigint;
  midC: bigint; // close at decision time (e.g. 11:30 ET)
  exitC: bigint; // close at exit time (e.g. 14:00 ET)
  closeC: bigint; // last bar close (16:00 ET)
  morningBps: bigint; // open -> mid
  aftBps: bigint; // mid -> exit
  aftCloseBps: bigint; // mid -> close
}

export interface DayStructureStats {
  days: number;
  qualifying: number; // days whose |morningBps| >= minMoveBps
  followHits: number; // afternoon sign == morning sign
  hitRateBps: bigint; // followHits / qualifying, in bps
  followWins: number; // "trade with the morning" afternoon return > 0
  followWinRateBps: bigint;
  avgFollowBps: bigint; // avg afternoon return when trading WITH the morning
  avgFollowCloseBps: bigint; // same but held to the close
  avgMorningBps: bigint; // avg |morning move| among qualifying days
}

const NY_TZ = "America/New_York";
const etFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: NY_TZ,
  hour12: false,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

/** Wall-clock ET calendar day + HH:mm for an epoch-ms instant (DST-correct). */
export function etParts(epochMs: number): { day: string; hm: string } {
  const parts = etFmt.formatToParts(new Date(epochMs));
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
  let hour = get("hour");
  if (hour === "24") hour = "00";
  return { day: `${get("year")}-${get("month")}-${get("day")}`, hm: `${hour}:${get("minute")}` };
}

export function groupByDay(bars: Bar[]): Map<string, Bar[]> {
  const byDay = new Map<string, Bar[]>();
  for (const b of bars) {
    const { day } = etParts(b.t);
    const arr = byDay.get(day) ?? [];
    arr.push(b);
    byDay.set(day, arr);
  }
  for (const arr of byDay.values()) arr.sort((a, b) => a.t - b.t);
  return byDay;
}

function retBps(now: bigint, base: bigint): bigint {
  if (base === 0n) return 0n;
  return ((now - base) * 10_000n) / base;
}

export interface DayStructureConfig {
  decisionHM?: string; // default "11:30" (10:30 central)
  exitHM?: string; // default "14:00" (1:00 ET)
  minMoveBps?: bigint; // ignore flat mornings; default 0
}

/** Build per-day records for days that contain both the decision and exit bar. */
export function buildDayRecords(bars: Bar[], cfg: DayStructureConfig = {}): DayRecord[] {
  const decisionHM = cfg.decisionHM ?? "11:30";
  const exitHM = cfg.exitHM ?? "14:00";
  const out: DayRecord[] = [];
  for (const [day, dayBars] of groupByDay(bars)) {
    if (dayBars.length < 3) continue;
    const first = dayBars[0]!;
    const last = dayBars[dayBars.length - 1]!;
    const midBar = dayBars.find((b) => etParts(b.t).hm === decisionHM);
    const exitBar = dayBars.find((b) => etParts(b.t).hm === exitHM);
    if (!midBar || !exitBar) continue;
    const openC = first.open;
    const midC = midBar.close;
    const exitC = exitBar.close;
    const closeC = last.close;
    out.push({
      day,
      openC,
      midC,
      exitC,
      closeC,
      morningBps: retBps(midC, openC),
      aftBps: retBps(exitC, midC),
      aftCloseBps: retBps(closeC, midC),
    });
  }
  return out;
}

const bigAbs = (x: bigint): bigint => (x < 0n ? -x : x);

/** Aggregate the continuation edge across qualifying days. */
export function summarizeDayStructure(records: DayRecord[], minMoveBps = 0n): DayStructureStats {
  const qualifying = records.filter((r) => bigAbs(r.morningBps) >= minMoveBps && r.morningBps !== 0n);
  const n = qualifying.length;
  let hits = 0;
  let wins = 0;
  let sumFollow = 0n;
  let sumFollowClose = 0n;
  let sumMorning = 0n;
  for (const r of qualifying) {
    const dir = r.morningBps > 0n ? 1n : -1n;
    const follow = dir * r.aftBps; // return from trading WITH the morning into the afternoon
    const followClose = dir * r.aftCloseBps;
    if ((r.aftBps > 0n) === (r.morningBps > 0n)) hits++;
    if (follow > 0n) wins++;
    sumFollow += follow;
    sumFollowClose += followClose;
    sumMorning += bigAbs(r.morningBps);
  }
  const nb = BigInt(Math.max(n, 1));
  return {
    days: records.length,
    qualifying: n,
    followHits: hits,
    hitRateBps: (BigInt(hits) * 10_000n) / nb,
    followWins: wins,
    followWinRateBps: (BigInt(wins) * 10_000n) / nb,
    avgFollowBps: sumFollow / nb,
    avgFollowCloseBps: sumFollowClose / nb,
    avgMorningBps: sumMorning / nb,
  };
}
