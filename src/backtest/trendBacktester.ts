/**
 * Trend/stance backtester: trades to match a per-bar desired stance, flipping
 * position when the stance changes. Fills at the bar CLOSE where the stance is
 * observed (close-based signal, no look-ahead beyond the current bar); friction
 * is charged per side to keep results honest. Any open position is marked out at
 * the final bar's close. Reuses the shared Trade/summary types.
 */

import type { Bar } from "./bars.js";
import { summarizeTrades, type Trade, type CostModel, type BacktestResult } from "./backtester.js";
import type { Direction } from "../strategy/meanReversion.js";
import type { Stance } from "../strategy/signals.js";

const MICRO_BPS = 10000n;

interface OpenPos {
  direction: Direction;
  entryCents: bigint;
  entryT: number;
}

function settle(pos: OpenPos, exitCents: bigint, exitT: number, notional: bigint, costs: CostModel): Trade {
  const dirSign = pos.direction === "long" ? 1n : -1n;
  const grossPnl = (dirSign * (exitCents - pos.entryCents) * notional) / pos.entryCents;
  const perSide = (notional * costs.perSideBps) / MICRO_BPS;
  const netPnl = grossPnl - perSide * 2n - costs.feeCents;
  return {
    entryT: pos.entryT,
    exitT,
    direction: pos.direction,
    entryCents: pos.entryCents,
    exitCents,
    reason: "time",
    netPnlCents: netPnl,
    returnBps: (netPnl * MICRO_BPS) / notional,
  };
}

export function runStanceBacktest(
  bars: Bar[],
  stance: Stance[],
  costs: CostModel,
  notionalCents = 100_000n,
): BacktestResult {
  const trades: Trade[] = [];
  let pos: OpenPos | null = null;

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]!;
    const want = stance[i] ?? "flat";
    if (pos && pos.direction !== want) {
      trades.push(settle(pos, bar.close, bar.t, notionalCents, costs));
      pos = null;
    }
    if (!pos && (want === "long" || want === "short")) {
      pos = { direction: want, entryCents: bar.close, entryT: bar.t };
    }
  }
  if (pos) {
    const last = bars[bars.length - 1]!;
    trades.push(settle(pos, last.close, last.t, notionalCents, costs));
  }
  return summarizeTrades(trades);
}
