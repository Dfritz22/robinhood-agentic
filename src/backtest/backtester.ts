/**
 * Deterministic bar backtester for the mean-reversion scalper. Integer-cents
 * math only. Conservative fill assumptions to avoid flattering results:
 *   - Entry at the signal bar's CLOSE (no look-ahead; the signal used closes up
 *     to and including that bar).
 *   - Exits are evaluated only on SUBSEQUENT bars.
 *   - When a bar's range spans both the stop and the target, the STOP is taken
 *     (pessimistic).
 *   - A per-side cost (spread/slippage in bps) is charged on BOTH fills, plus a
 *     fixed per-trade fee — so "small profit" claims must survive real friction.
 *
 * The cost model is the whole point: on SPY shares friction is ~0 (a clean test
 * of whether the signal has ANY directional edge); crank it up to model the far
 * wider options spread before trusting the idea on options.
 */

import type { Bar } from "./bars.js";
import { meanReversionSignal, type Direction, type ScalperConfig } from "../strategy/meanReversion.js";

export interface CostModel {
  /** Cost charged on EACH fill (entry and exit), in bps of notional. */
  perSideBps: bigint;
  /** Fixed fee per round-trip trade, in cents. */
  feeCents: bigint;
}

export interface BacktestConfig {
  strategy: ScalperConfig;
  costs: CostModel;
  /** Notional per trade in cents (scales P&L; default $1,000). */
  notionalCents?: bigint;
}

export type ExitReason = "tp" | "stop" | "time";

export interface Trade {
  entryT: number;
  exitT: number;
  direction: Direction;
  entryCents: bigint;
  exitCents: bigint;
  reason: ExitReason;
  netPnlCents: bigint;
  returnBps: bigint;
}

export interface BacktestResult {
  trades: Trade[];
  count: number;
  wins: number;
  losses: number;
  winRateBps: bigint; // 10000 = 100%
  totalPnlCents: bigint;
  expectancyCents: bigint; // mean net P&L per trade
  avgWinCents: bigint;
  avgLossCents: bigint;
  profitFactorBps: bigint; // gross wins / gross losses, 10000 = 1.0x; -1 = no losses
  maxDrawdownCents: bigint;
  byReason: Record<ExitReason, number>;
}

interface OpenPosition {
  direction: Direction;
  entryCents: bigint;
  entryIdx: number;
  entryT: number;
}

const MICRO_BPS = 10000n;

function stopAndTarget(entry: bigint, dir: Direction, cfg: ScalperConfig): { stop: bigint; target: bigint } {
  const tpMove = (entry * cfg.takeProfitBps) / MICRO_BPS;
  const slMove = (entry * cfg.stopLossBps) / MICRO_BPS;
  return dir === "long"
    ? { stop: entry - slMove, target: entry + tpMove }
    : { stop: entry + slMove, target: entry - tpMove };
}

/** Resolve an exit on bar `b` for an open position; null if it survives the bar. */
function resolveExit(
  pos: OpenPosition,
  b: Bar,
  heldBars: number,
  cfg: ScalperConfig,
): { exit: bigint; reason: ExitReason } | null {
  const { stop, target } = stopAndTarget(pos.entryCents, pos.direction, cfg);
  if (pos.direction === "long") {
    if (b.low <= stop) return { exit: stop, reason: "stop" };
    if (b.high >= target) return { exit: target, reason: "tp" };
  } else {
    if (b.high >= stop) return { exit: stop, reason: "stop" };
    if (b.low <= target) return { exit: target, reason: "tp" };
  }
  if (heldBars >= cfg.maxHoldBars) return { exit: b.close, reason: "time" };
  return null;
}

export function runBacktest(bars: Bar[], config: BacktestConfig): BacktestResult {
  const cfg = config.strategy;
  const notional = config.notionalCents ?? 100_000n;
  const trades: Trade[] = [];
  const closes: bigint[] = [];
  let pos: OpenPosition | null = null;

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]!;
    closes.push(bar.close);

    if (pos) {
      const held = i - pos.entryIdx;
      const hit = resolveExit(pos, bar, held, cfg);
      if (hit) {
        trades.push(settle(pos, hit.exit, bar.t, hit.reason, notional, config.costs));
        pos = null;
      }
      continue; // one action per bar; don't re-enter on an exit bar
    }

    const sig = meanReversionSignal(closes, cfg);
    if (sig) {
      pos = { direction: sig.direction, entryCents: bar.close, entryIdx: i, entryT: bar.t };
    }
  }

  return summarizeTrades(trades);
}

function settle(
  pos: OpenPosition,
  exitCents: bigint,
  exitT: number,
  reason: ExitReason,
  notional: bigint,
  costs: CostModel,
): Trade {
  const dirSign = pos.direction === "long" ? 1n : -1n;
  const grossPnl = (dirSign * (exitCents - pos.entryCents) * notional) / pos.entryCents;
  const perSide = (notional * costs.perSideBps) / MICRO_BPS;
  const netPnl = grossPnl - perSide * 2n - costs.feeCents;
  const returnBps = (netPnl * MICRO_BPS) / notional;
  return {
    entryT: pos.entryT,
    exitT,
    direction: pos.direction,
    entryCents: pos.entryCents,
    exitCents,
    reason,
    netPnlCents: netPnl,
    returnBps,
  };
}

export function summarizeTrades(trades: Trade[]): BacktestResult {
  const byReason: Record<ExitReason, number> = { tp: 0, stop: 0, time: 0 };
  let wins = 0;
  let losses = 0;
  let totalPnl = 0n;
  let grossWin = 0n;
  let grossLoss = 0n;
  let cum = 0n;
  let peak = 0n;
  let maxDd = 0n;

  for (const t of trades) {
    byReason[t.reason]++;
    totalPnl += t.netPnlCents;
    if (t.netPnlCents > 0n) {
      wins++;
      grossWin += t.netPnlCents;
    } else {
      losses++;
      grossLoss += -t.netPnlCents;
    }
    cum += t.netPnlCents;
    if (cum > peak) peak = cum;
    const dd = peak - cum;
    if (dd > maxDd) maxDd = dd;
  }

  const count = trades.length;
  const n = count === 0 ? 1n : BigInt(count);
  return {
    trades,
    count,
    wins,
    losses,
    winRateBps: count === 0 ? 0n : (BigInt(wins) * 10000n) / BigInt(count),
    totalPnlCents: totalPnl,
    expectancyCents: totalPnl / n,
    avgWinCents: wins === 0 ? 0n : grossWin / BigInt(wins),
    avgLossCents: losses === 0 ? 0n : grossLoss / BigInt(losses),
    profitFactorBps: grossLoss === 0n ? -1n : (grossWin * 10000n) / grossLoss,
    maxDrawdownCents: maxDd,
    byReason,
  };
}
