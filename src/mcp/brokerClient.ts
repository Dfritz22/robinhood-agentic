/**
 * BrokerClient — the stable internal interface to the broker (docs/DESIGN.md
 * §2.5, §5.3). Everything above this line (risk, state) is broker-agnostic;
 * everything below (McpBrokerClient, and later SimulatedBrokerClient for paper
 * mode) is broker-specific.
 *
 * Design constraints encoded here:
 * - Reads and writes are separate methods; writes require an OrderApproval
 *   token so the risk module is the only thing that can trigger execution.
 * - The MCP layer performs NO risk or sizing logic — it transmits exactly what
 *   was approved, after local schema validation.
 */

import type {
  EquityOrder,
  OptionOrder,
  OrderApproval,
} from "../core/models.js";

/** Normalized result of a broker read/write. `data` is the parsed payload. */
export interface BrokerResult {
  data: unknown;
  /** True if the broker flagged the tool call as an error. */
  isError: boolean;
  /** Raw text content, when the payload was not structured JSON. */
  text?: string;
}

/** Pre-trade simulation result from a `review_*` call. */
export interface ReviewResult {
  data: unknown;
  isError: boolean;
  text?: string;
}

/** Query filters for listing equity orders (mirrors get_equity_orders). */
export interface EquityOrderQuery {
  accountNumber: string;
  orderId?: string;
  state?: string;
  symbol?: string;
  createdAtGte?: string;
  placedAgent?: string;
  cursor?: string;
}

/** A local, fail-closed validation failure raised before any wire call. */
export class OrderValidationError extends Error {
  constructor(
    message: string,
    readonly correlationId?: string,
  ) {
    super(message);
    this.name = "OrderValidationError";
  }
}

export interface BrokerClient {
  // ---- Reads ----
  getAccounts(): Promise<BrokerResult>;
  getPortfolio(accountNumber: string): Promise<BrokerResult>;
  getEquityPositions(accountNumber: string, cursor?: string): Promise<BrokerResult>;
  getOptionPositions(accountNumber: string, cursor?: string): Promise<BrokerResult>;
  getEquityQuotes(symbols: string[]): Promise<BrokerResult>;
  getOptionQuotes(instrumentIds: string[]): Promise<BrokerResult>;
  getEquityOrders(query: EquityOrderQuery): Promise<BrokerResult>;

  // ---- Pre-trade simulation (read; no order created) ----
  reviewEquityOrder(order: EquityOrder): Promise<ReviewResult>;
  reviewOptionOrder(order: OptionOrder): Promise<ReviewResult>;

  // ---- Writes (require a risk-gate approval) ----
  placeEquityOrder(order: EquityOrder, approval: OrderApproval): Promise<BrokerResult>;
  placeOptionOrder(order: OptionOrder, approval: OrderApproval): Promise<BrokerResult>;
  cancelEquityOrder(accountNumber: string, orderId: string): Promise<BrokerResult>;
  cancelOptionOrder(accountNumber: string, orderId: string): Promise<BrokerResult>;
}
