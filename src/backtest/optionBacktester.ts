/**
 * Options backtest engine. Entry signal fires on the UNDERLYING (SPY) mean
 * reversion; the trade is expressed by BUYING an option in the signal's
 * direction (long => call, short => put). Once held you are simply LONG PREMIUM,
 * so exits (take-profit / hard stop / time) are applied to the OPTION's own
 * price series — that is the P&L you actually live, including the option's
 * leverage and theta decay (both baked into real traded bars).
 *
 * Conservative like the equity backtester: enter at the option bar CLOSE aligned
 * to the signal bar, manage only on SUBSEQUENT option bars, take the STOP first
 * when a bar spans both stop and target. Integer-cents math only.
 */

import type { Bar } from "./bars.js";
import { meanReversionSignal, type ScalperConfig } from "../strategy/meanReversion.js";
import { summarizeTrades, type BacktestResult, type ExitReason, type Trade } from "./backtester.js";
import { bigMax } from "../core/money.js";

export interface OptionExitConfig {
  /** Small premium take-profit (bps of premium). */
  takeProfitBps: bigint;
  /** Hard premium stop (bps of premium) — the survival mechanism. */
  stopLossBps: bigint;
  /** Force-exit after this many option bars. */
  maxHoldBars: number;
}

export interface OptionCostModel {
  /** Spread/slippage charged per fill, in bps of premium. SPY ~= 0 per user. */
  perSideBps: bigint;
  /** Fixed fee per round-trip contract, in cents. Robinhood = 0. */
  feeCents: bigint;
}

const MULT = 100n; // shares per option contract
const BPS = 10000n;

function indexByTime(bars: Bar[]): Map<number, number> {
  const m = new Map<number, number>();
  bars.forEach((b, i) => m.set(b.t, i));
  return m;
}

/**
 * Backtest one window: SPY bars drive the signal; callBars/putBars are the
 * aligned option series for the chosen call/put contract. Returns the trades.
 *
 * `minEntryCents` skips entries on ultra-cheap (near-worthless / deep-decayed)
 * options where a percentage target rounds below the 1-cent quote tick and would
 * fabricate phantom fills — real option prices trade in penny increments.
 */
export function backtestOptionWindow(
  spy: Bar[],
  callBars: Bar[],
  putBars: Bar[],
  signal: ScalperConfig,
  exit: OptionExitConfig,
  costs: OptionCostModel = { perSideBps: 0n, feeCents: 0n },
  minEntryCents = 50n,
): Trade[] {
  const trades: Trade[] = [];
  const callIdx = indexByTime(callBars);
  const putIdx = indexByTime(putBars);
  const closes: bigint[] = [];
  let cooldownUntil = -Infinity; // option exit time; no new entry until after this

  for (let i = 0; i < spy.length; i++) {
    const bar = spy[i]!;
    closes.push(bar.close);
    if (bar.t <= cooldownUntil) continue;

    const sig = meanReversionSignal(closes, signal);
    if (!sig) continue;

    const series = sig.direction === "long" ? callBars : putBars;
    const idxMap = sig.direction === "long" ? callIdx : putIdx;
    const entryIdx = idxMap.get(bar.t);
    if (entryIdx === undefined) continue; // no tradable option bar at this timestamp

    const entryBar = series[entryIdx]!;
    const entry = entryBar.close;
    if (entry < minEntryCents) continue; // premium too small for % targets to be meaningful

    // Targets rounded to whole-cent quote ticks; take-profit must move >= 1 cent.
    const tpMove = bigMax((entry * exit.takeProfitBps + BPS - 1n) / BPS, 1n);
    const tp = entry + tpMove;
    const stop = entry - (entry * exit.stopLossBps) / BPS;
    const entryCost = (entry * MULT * costs.perSideBps) / BPS;

    let exited = false;
    for (let j = entryIdx + 1; j < series.length; j++) {
      const ob = series[j]!;
      const held = j - entryIdx;
      let exitPx: bigint | null = null;
      let reason: ExitReason | null = null;
      if (ob.low <= stop) {
        exitPx = stop;
        reason = "stop";
      } else if (ob.high >= tp) {
        exitPx = tp;
        reason = "tp";
      } else if (held >= exit.maxHoldBars) {
        exitPx = ob.close;
        reason = "time";
      }
      if (exitPx !== null && reason !== null) {
        trades.push(settleOption(sig.direction, entry, exitPx, entryBar.t, ob.t, reason, entryCost, costs));
        cooldownUntil = ob.t;
        exited = true;
        break;
      }
    }
    if (!exited && series.length - 1 > entryIdx) {
      const last = series[series.length - 1]!;
      trades.push(settleOption(sig.direction, entry, last.close, entryBar.t, last.t, "time", entryCost, costs));
      cooldownUntil = last.t;
    }
  }
  return trades;
}

function settleOption(
  direction: "long" | "short",
  entry: bigint,
  exitPx: bigint,
  entryT: number,
  exitT: number,
  reason: ExitReason,
  entryCost: bigint,
  costs: OptionCostModel,
): Trade {
  const gross = (exitPx - entry) * MULT; // always long premium once held
  const exitCost = (exitPx * MULT * costs.perSideBps) / BPS;
  const netPnl = gross - entryCost - exitCost - costs.feeCents;
  return {
    entryT,
    exitT,
    direction,
    entryCents: entry,
    exitCents: exitPx,
    reason,
    netPnlCents: netPnl,
    returnBps: (netPnl * BPS) / (entry * MULT),
  };
}

export function summarizeOptionTrades(trades: Trade[]): BacktestResult {
  return summarizeTrades(trades);
}
