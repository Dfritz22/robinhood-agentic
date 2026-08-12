/**
 * Core domain models for the deterministic trading agent.
 *
 * These are the internal, broker-agnostic types that flow between the risk
 * module and the MCP integration layer (see docs/DESIGN.md §2.5, §5.3). Money
 * quantities and prices are decimal *strings* — the exact wire format the
 * Robinhood MCP tools expect — so no float rounding is ever introduced at the
 * boundary. Higher layers (risk/sizing) do their math in Decimal and serialize
 * to these strings only at the edge.
 *
 * This file contains NO strategy logic and NO risk thresholds — only shapes.
 */

export type Side = "buy" | "sell";
export type EquityOrderType = "market" | "limit" | "stop_market" | "stop_limit";
export type OptionOrderType = "limit" | "market" | "stop_limit" | "stop_market";
export type TimeInForce = "gfd" | "gtc";
export type EquityMarketHours = "regular_hours" | "extended_hours" | "all_day_hours";
export type OptionMarketHours =
  | "regular_hours"
  | "regular_curb_hours"
  | "regular_curb_overnight_hours";
export type OptionDirection = "debit" | "credit";
export type PositionEffect = "open" | "close";

/**
 * An abstract action to evaluate, emitted by the (out-of-scope) strategy plugin
 * via the placeholder decision engine. It says *what* and *which direction* —
 * never *how large*. Sizing is the risk module's exclusive job.
 */
export interface Intent {
  symbol: string;
  side: Side;
  /** Idempotency/audit key that flows through to the order's ref_id. */
  correlationId: string;
  /** Event time in epoch ms (injected, never read from the wall clock). */
  timestamp: number;
  /** Optional advisory notional (decimal string); the risk module may ignore it. */
  requestedNotionalHint?: string;
}

/** A normalized, timestamped market quote used for freshness + sizing. */
export interface MarketSnapshot {
  symbol: string;
  /** Last trade price as a decimal string. */
  last: string;
  bid?: string;
  ask?: string;
  /** Epoch ms the quote was received (drives staleness checks). */
  receivedAt: number;
  source: string;
}

/** A specified tax lot for lot-level selling (sell orders only). */
export interface TaxLot {
  openLotId: string;
  /** Shares to sell from this lot, as a positive decimal string. */
  quantity: string;
}

/**
 * A fully-formed equity order ready for review/execution. Produced by the risk
 * module, never by strategy code. `correlationId` is the idempotency key and
 * becomes the broker `ref_id`.
 */
export interface EquityOrder {
  accountNumber: string;
  symbol: string;
  side: Side;
  type: EquityOrderType;
  /** Provide exactly one of `quantity` or `dollarAmount`. */
  quantity?: string;
  /** USD notional; only valid with `type: "market"`. */
  dollarAmount?: string;
  /** Required for `limit` / `stop_limit`. */
  limitPrice?: string;
  /** Required for `stop_market` / `stop_limit`. */
  stopPrice?: string;
  timeInForce?: TimeInForce;
  marketHours?: EquityMarketHours;
  /** Specified-lot selling (sell only). */
  taxLots?: TaxLot[];
  correlationId: string;
}

/** A single option leg (1–4 legs per order, all on the same underlying). */
export interface OptionLeg {
  optionId: string;
  side: Side;
  positionEffect: PositionEffect;
  /** Contracts for this leg per unit of order quantity. Defaults to 1. */
  ratioQuantity?: number;
}

/**
 * A fully-formed option order ready for review/execution. Produced by the risk
 * module. `correlationId` becomes the broker `ref_id`.
 */
export interface OptionOrder {
  accountNumber: string;
  legs: OptionLeg[];
  /** Positive integer contract count, as a string. */
  quantity: string;
  /** Required with ≥2 legs; omit for a single leg (derived from its side). */
  direction?: OptionDirection;
  type?: OptionOrderType;
  /** Net limit price; required for limit/stop_limit, omitted for market/stop_market. */
  price?: string;
  /** Required for stop_limit/stop_market, omitted for limit/market. */
  stopPrice?: string;
  timeInForce?: TimeInForce;
  marketHours?: OptionMarketHours;
  correlationId: string;
}

/** A machine-readable rejection carrying a stable reason code. */
export interface Rejection {
  reasonCode: string;
  detail: string;
  correlationId?: string;
}

/**
 * Risk-gate authorization token (see docs/DESIGN.md §1.4: "The risk module is
 * the only component permitted to hand an order to the MCP layer").
 *
 * This branded type is the structural seam that enforces that contract: the MCP
 * `place*` methods require an `OrderApproval`, and only the risk module is
 * meant to call `mintOrderApproval`. The token binds to a specific
 * `correlationId`, so an approval for one order cannot be replayed for another.
 */
declare const approvalBrand: unique symbol;

export interface OrderApproval {
  readonly [approvalBrand]: true;
  /** Must equal the order's `correlationId` the approval authorizes. */
  readonly correlationId: string;
  /** Ordered list of risk checks evaluated, for the audit trail. */
  readonly riskTrace: readonly string[];
}

/**
 * Mint a risk-gate approval. RISK MODULE ONLY — no other component may call
 * this. It exists so the MCP layer can require proof that an order passed the
 * deterministic risk envelope before it is transmitted.
 */
export function mintOrderApproval(
  correlationId: string,
  riskTrace: readonly string[],
): OrderApproval {
  // The brand is a compile-time phantom only; never materialized at runtime.
  return { correlationId, riskTrace } as unknown as OrderApproval;
}
