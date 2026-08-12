/**
 * AgentState — the authoritative internal state the risk module reads
 * (docs/DESIGN.md §2.4). It holds virtual equity, per-symbol positions (as
 * average-cost lots), daily counters, the high-water mark, the consecutive-loss
 * counter, and the run-state machine.
 *
 * Positions are tracked as (quantity, cost) lots so a sell can compute a
 * deterministic REALIZED PnL: proceeds minus the average cost of the shares
 * sold. Realized PnL is the only thing that moves virtual equity here — buys
 * merely swap cash for stock of equal cost, so they leave equity unchanged.
 * Unrealized (mark-to-market) PnL is deliberately NOT applied to equity: it
 * would require continuously trusted quotes for every open position, and the
 * per-position stop-loss (§3.4) already covers open-position losses. Equity
 * therefore tracks the realized curve, which is what drawdown and loss-scaling
 * consume.
 *
 * Money is integer cents; share quantities are integer micro-shares (1e6),
 * matching core/money.ts `sharesValueCents`. No IEEE floats touch this path.
 */

import { bigMax, bigMin } from "../core/money.js";

/** Operational run state (docs/DESIGN.md §3.4). */
export type RunState = "RUNNING" | "PAUSED" | "HALTED";

/** Shares are tracked with 6 decimal places of precision (micro-shares). */
const MICRO = 1_000_000n;

/** An average-cost position lot. */
interface PositionLot {
  /** Held quantity in micro-shares (shares * 1e6). */
  qtyMicro: bigint;
  /** Total cost basis of the held shares, in cents. */
  costCents: bigint;
}

/** A single fill's effect on state, returned for journaling. */
export interface FillOutcome {
  realizedPnlCents: bigint;
  positionQtyMicro: bigint;
  positionCostCents: bigint;
}

/** Read-only view the risk engine consumes. */
export interface RiskStateView {
  runState: RunState;
  virtualEquityCents(): bigint;
  /** Cost basis of the open position in `symbol` (0 if flat). */
  positionValueCents(symbol: string): bigint;
  /** Cumulative traded notional for the current session. */
  dailyNotionalCents(): bigint;
  /** Peak virtual equity, for drawdown. */
  highWaterMarkCents(): bigint;
  consecutiveLosses(): number;
}

export class AgentState implements RiskStateView {
  runState: RunState = "RUNNING";

  private virtualEquity: bigint;
  private highWaterMark: bigint;
  private dailyNotional = 0n;
  private dailyRealizedPnl = 0n;
  private dailyOrders = 0;
  private losses = 0;
  private positions = new Map<string, PositionLot>();

  constructor(virtualEquityStartCents: bigint) {
    this.virtualEquity = virtualEquityStartCents;
    this.highWaterMark = virtualEquityStartCents;
  }

  virtualEquityCents(): bigint {
    return this.virtualEquity;
  }

  /** Cost basis of the held shares in `symbol` (0 if flat). */
  positionValueCents(symbol: string): bigint {
    return this.positions.get(symbol.toUpperCase())?.costCents ?? 0n;
  }

  /** Held quantity in micro-shares for `symbol` (0 if flat). */
  positionQtyMicro(symbol: string): bigint {
    return this.positions.get(symbol.toUpperCase())?.qtyMicro ?? 0n;
  }

  /** Uppercased symbols the agent currently believes it holds (cost > 0). */
  heldSymbols(): string[] {
    const held: string[] = [];
    for (const [symbol, lot] of this.positions) {
      if (lot.costCents > 0n) held.push(symbol);
    }
    return held;
  }

  dailyNotionalCents(): bigint {
    return this.dailyNotional;
  }

  /** Realized PnL booked in the current session (signed cents). */
  dailyRealizedPnlCents(): bigint {
    return this.dailyRealizedPnl;
  }

  /** Number of orders filled in the current session. */
  dailyOrderCount(): number {
    return this.dailyOrders;
  }

  highWaterMarkCents(): bigint {
    return this.highWaterMark;
  }

  consecutiveLosses(): number {
    return this.losses;
  }

  // ---- Mutations (used by the state/ledger loop; not by the risk engine) ----

  setRunState(state: RunState): void {
    this.runState = state;
  }

  /** Record executed notional against the daily counter. */
  addDailyNotional(cents: bigint): void {
    this.dailyNotional += cents;
  }

  /**
   * Apply a fill to the position ledger and (for sells) book realized PnL.
   *
   * Buys add shares and cost. Sells release the average cost of the shares sold
   * and realize proceeds − cost released; that realized amount moves virtual
   * equity (rolling the high-water mark), updates the consecutive-loss counter,
   * and accrues into the daily realized-PnL counter. Over-sells are clamped to
   * the held quantity (a real over-sell would already have paused the agent at
   * reconciliation). Returns the fill's effect for the audit journal.
   */
  recordFill(fill: {
    symbol: string;
    side: "buy" | "sell";
    qtyMicro: bigint;
    notionalCents: bigint;
  }): FillOutcome {
    const key = fill.symbol.toUpperCase();
    const lot: PositionLot = this.positions.get(key) ?? { qtyMicro: 0n, costCents: 0n };
    this.dailyOrders += 1;

    let realized = 0n;
    if (fill.side === "buy") {
      lot.qtyMicro += fill.qtyMicro;
      lot.costCents += fill.notionalCents;
    } else {
      const held = lot.qtyMicro;
      const sold = held > 0n ? bigMin(fill.qtyMicro, held) : 0n;
      // Proceeds for the shares actually sold (scaled down if we clamped).
      const proceeds = fill.qtyMicro > 0n ? (fill.notionalCents * sold) / fill.qtyMicro : 0n;
      const costReleased = held > 0n ? (lot.costCents * sold) / held : 0n;
      realized = proceeds - costReleased;
      lot.qtyMicro = held - sold;
      lot.costCents -= costReleased;
      if (realized !== 0n) {
        this.setVirtualEquity(this.virtualEquity + realized);
        this.recordRealizedResult(realized > 0n);
        this.dailyRealizedPnl += realized;
      }
    }

    if (lot.qtyMicro <= 0n || lot.costCents <= 0n) {
      this.positions.delete(key);
      return { realizedPnlCents: realized, positionQtyMicro: 0n, positionCostCents: 0n };
    }
    this.positions.set(key, lot);
    return { realizedPnlCents: realized, positionQtyMicro: lot.qtyMicro, positionCostCents: lot.costCents };
  }

  /**
   * Seed a position's cost basis directly (tests and reconstruction seams). A
   * new position is given one whole share by default so its implied average
   * price is well-defined; pass `qtyMicro` for precise control.
   */
  setPositionValue(symbol: string, costCents: bigint, qtyMicro: bigint = MICRO): void {
    const key = symbol.toUpperCase();
    if (costCents <= 0n) {
      this.positions.delete(key);
      return;
    }
    this.positions.set(key, { qtyMicro, costCents });
  }

  /** Update virtual equity and roll the high-water mark forward. */
  setVirtualEquity(cents: bigint): void {
    this.virtualEquity = cents;
    this.highWaterMark = bigMax(this.highWaterMark, cents);
  }

  /** A realized loss increments the streak; a gain resets it. */
  recordRealizedResult(gain: boolean): void {
    this.losses = gain ? 0 : this.losses + 1;
  }

  /** Reset per-session counters at the configured session boundary. */
  resetDaily(): void {
    this.dailyNotional = 0n;
    this.dailyRealizedPnl = 0n;
    this.dailyOrders = 0;
  }
}
