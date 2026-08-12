/**
 * McpBrokerClient — the real broker adapter over the Robinhood agentic MCP
 * tools. Implements the BrokerClient interface (docs/DESIGN.md §2.5).
 *
 * Responsibilities:
 * - Map internal domain orders to the exact MCP tool argument shapes captured
 *   in mcp-schemas.json.
 * - Locally schema-validate every outbound order BEFORE sending; malformed
 *   orders are rejected here and never transmitted (fail-closed).
 * - Attach the order's correlationId as `ref_id` for broker-side idempotency.
 * - Retry reads with backoff; NEVER auto-retry writes (guards against double
 *   execution — the caller must reconcile via getEquityOrders first).
 *
 * This adapter contains NO risk or sizing logic. It refuses to place an order
 * unless it is handed a matching OrderApproval minted by the risk module.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type {
  EquityOrder,
  OptionOrder,
  OrderApproval,
} from "../core/models.js";
import {
  type BrokerClient,
  type BrokerResult,
  type EquityOrderQuery,
  type ReviewResult,
  OrderValidationError,
} from "./brokerClient.js";

/** Minimal shape of an MCP tool-call result that we read from. */
interface RawToolResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

const POSITIVE_DECIMAL = /^\d+(\.\d+)?$/;
const POSITIVE_INTEGER = /^\d+$/;

function isPositiveDecimal(value: string): boolean {
  return POSITIVE_DECIMAL.test(value) && Number(value) > 0;
}

function isPositiveInteger(value: string): boolean {
  return POSITIVE_INTEGER.test(value) && Number(value) > 0;
}

/** Drops keys whose value is undefined so optional args are simply omitted. */
function compact<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined),
  );
}

export interface McpBrokerClientOptions {
  /** Read retry attempts (writes are never retried). Default 3. */
  readRetries?: number;
  /** Base backoff in ms between read retries. Default 250. */
  readBackoffMs?: number;
}

export class McpBrokerClient implements BrokerClient {
  private readonly readRetries: number;
  private readonly readBackoffMs: number;

  constructor(
    private readonly client: Client,
    options: McpBrokerClientOptions = {},
  ) {
    this.readRetries = options.readRetries ?? 3;
    this.readBackoffMs = options.readBackoffMs ?? 250;
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  getAccounts(): Promise<BrokerResult> {
    return this.read("get_accounts", {});
  }

  getPortfolio(accountNumber: string): Promise<BrokerResult> {
    return this.read("get_portfolio", { account_number: accountNumber });
  }

  getEquityPositions(accountNumber: string, cursor?: string): Promise<BrokerResult> {
    return this.read(
      "get_equity_positions",
      compact({ account_number: accountNumber, cursor }),
    );
  }

  getOptionPositions(accountNumber: string, cursor?: string): Promise<BrokerResult> {
    return this.read(
      "get_option_positions",
      compact({ account_number: accountNumber, cursor }),
    );
  }

  getEquityQuotes(symbols: string[]): Promise<BrokerResult> {
    return this.read("get_equity_quotes", { symbols });
  }

  getOptionQuotes(instrumentIds: string[]): Promise<BrokerResult> {
    return this.read("get_option_quotes", { instrument_ids: instrumentIds });
  }

  getEquityOrders(query: EquityOrderQuery): Promise<BrokerResult> {
    return this.read(
      "get_equity_orders",
      compact({
        account_number: query.accountNumber,
        order_id: query.orderId,
        state: query.state,
        symbol: query.symbol,
        created_at_gte: query.createdAtGte,
        placed_agent: query.placedAgent,
        cursor: query.cursor,
      }),
    );
  }

  // ---------------------------------------------------------------------------
  // Pre-trade simulation (read-only; no order created)
  // ---------------------------------------------------------------------------

  async reviewEquityOrder(order: EquityOrder): Promise<ReviewResult> {
    this.validateEquityOrder(order);
    return this.read("review_equity_order", this.equityOrderArgs(order, false));
  }

  async reviewOptionOrder(order: OptionOrder): Promise<ReviewResult> {
    this.validateOptionOrder(order);
    return this.read("review_option_order", this.optionOrderArgs(order, false));
  }

  // ---------------------------------------------------------------------------
  // Writes (require a matching risk-gate approval; never auto-retried)
  // ---------------------------------------------------------------------------

  async placeEquityOrder(
    order: EquityOrder,
    approval: OrderApproval,
  ): Promise<BrokerResult> {
    this.assertApproval(order.correlationId, approval);
    this.validateEquityOrder(order);
    return this.write("place_equity_order", this.equityOrderArgs(order, true));
  }

  async placeOptionOrder(
    order: OptionOrder,
    approval: OrderApproval,
  ): Promise<BrokerResult> {
    this.assertApproval(order.correlationId, approval);
    this.validateOptionOrder(order);
    return this.write("place_option_order", this.optionOrderArgs(order, true));
  }

  cancelEquityOrder(accountNumber: string, orderId: string): Promise<BrokerResult> {
    return this.write("cancel_equity_order", {
      account_number: accountNumber,
      order_id: orderId,
    });
  }

  cancelOptionOrder(accountNumber: string, orderId: string): Promise<BrokerResult> {
    return this.write("cancel_option_order", {
      account_number: accountNumber,
      order_id: orderId,
    });
  }

  // ---------------------------------------------------------------------------
  // Local, fail-closed order validation (structural — NOT risk logic)
  // ---------------------------------------------------------------------------

  private validateEquityOrder(order: EquityOrder): void {
    const fail = (msg: string): never => {
      throw new OrderValidationError(msg, order.correlationId);
    };

    if (!order.accountNumber) fail("accountNumber is required");
    if (!order.symbol) fail("symbol is required");

    const hasQuantity = order.quantity !== undefined;
    const hasDollar = order.dollarAmount !== undefined;
    if (hasQuantity === hasDollar) {
      fail("provide exactly one of quantity or dollarAmount");
    }
    if (hasDollar && order.type !== "market") {
      fail("dollarAmount requires type=market");
    }
    if (order.quantity !== undefined && !isPositiveDecimal(order.quantity)) {
      fail(`quantity must be a positive decimal string, got "${order.quantity}"`);
    }
    if (order.dollarAmount !== undefined && !isPositiveDecimal(order.dollarAmount)) {
      fail(`dollarAmount must be a positive decimal string, got "${order.dollarAmount}"`);
    }

    const needsLimit = order.type === "limit" || order.type === "stop_limit";
    const needsStop = order.type === "stop_market" || order.type === "stop_limit";
    if (needsLimit && order.limitPrice === undefined) {
      fail(`limitPrice is required for type=${order.type}`);
    }
    if (needsStop && order.stopPrice === undefined) {
      fail(`stopPrice is required for type=${order.type}`);
    }
    if (order.limitPrice !== undefined && !isPositiveDecimal(order.limitPrice)) {
      fail(`limitPrice must be a positive decimal string, got "${order.limitPrice}"`);
    }
    if (order.stopPrice !== undefined && !isPositiveDecimal(order.stopPrice)) {
      fail(`stopPrice must be a positive decimal string, got "${order.stopPrice}"`);
    }

    if (order.taxLots && order.taxLots.length > 0) {
      if (order.side !== "sell") fail("taxLots are only valid on sell orders");
      for (const lot of order.taxLots) {
        if (!lot.openLotId) fail("taxLots entries require openLotId");
        if (!isPositiveDecimal(lot.quantity)) {
          fail(`tax lot quantity must be a positive decimal string, got "${lot.quantity}"`);
        }
      }
    }
  }

  private validateOptionOrder(order: OptionOrder): void {
    const fail = (msg: string): never => {
      throw new OrderValidationError(msg, order.correlationId);
    };

    if (!order.accountNumber) fail("accountNumber is required");
    if (!order.legs || order.legs.length < 1 || order.legs.length > 4) {
      fail("an option order must have between 1 and 4 legs");
    }
    if (!isPositiveInteger(order.quantity)) {
      fail(`quantity must be a positive integer string, got "${order.quantity}"`);
    }

    const singleLeg = order.legs.length === 1;
    const type = order.type ?? "limit";

    if (!singleLeg && order.direction === undefined) {
      fail("direction (debit|credit) is required for multi-leg orders");
    }
    if (!singleLeg && type !== "limit") {
      fail("multi-leg orders support type=limit only");
    }

    const needsPrice = type === "limit" || type === "stop_limit";
    const needsStop = type === "stop_limit" || type === "stop_market";
    if (needsPrice && order.price === undefined) {
      fail(`price is required for type=${type}`);
    }
    if (!needsPrice && order.price !== undefined) {
      fail(`price must be omitted for type=${type}`);
    }
    if (needsStop && order.stopPrice === undefined) {
      fail(`stopPrice is required for type=${type}`);
    }
    if (!needsStop && order.stopPrice !== undefined) {
      fail(`stopPrice must be omitted for type=${type}`);
    }
    if (order.price !== undefined && !isPositiveDecimal(order.price)) {
      fail(`price must be a positive decimal string, got "${order.price}"`);
    }
    if (order.stopPrice !== undefined && !isPositiveDecimal(order.stopPrice)) {
      fail(`stopPrice must be a positive decimal string, got "${order.stopPrice}"`);
    }

    for (const leg of order.legs) {
      if (!leg.optionId) fail("each leg requires optionId");
      if (leg.ratioQuantity !== undefined) {
        if (!Number.isInteger(leg.ratioQuantity) || leg.ratioQuantity < 1) {
          fail("ratioQuantity must be a positive integer");
        }
        if (singleLeg && leg.ratioQuantity !== 1) {
          fail("ratioQuantity must be 1 on a single-leg order");
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Argument mapping (internal order -> exact MCP tool args)
  // ---------------------------------------------------------------------------

  private equityOrderArgs(order: EquityOrder, forPlacement: boolean): Record<string, unknown> {
    return compact({
      account_number: order.accountNumber,
      symbol: order.symbol,
      side: order.side,
      type: order.type,
      quantity: order.quantity,
      dollar_amount: order.dollarAmount,
      limit_price: order.limitPrice,
      stop_price: order.stopPrice,
      time_in_force: order.timeInForce,
      market_hours: order.marketHours,
      tax_lots: order.taxLots?.map((lot) => ({
        open_lot_id: lot.openLotId,
        quantity: lot.quantity,
      })),
      // Idempotency key only matters on the real write.
      ref_id: forPlacement ? order.correlationId : undefined,
    });
  }

  private optionOrderArgs(order: OptionOrder, forPlacement: boolean): Record<string, unknown> {
    const singleLeg = order.legs.length === 1;
    return compact({
      account_number: order.accountNumber,
      legs: order.legs.map((leg) =>
        compact({
          option_id: leg.optionId,
          side: leg.side,
          position_effect: leg.positionEffect,
          ratio_quantity: leg.ratioQuantity,
        }),
      ),
      quantity: order.quantity,
      // Direction is derived from the single leg's side; omit it there.
      direction: singleLeg ? undefined : order.direction,
      type: order.type,
      price: order.price,
      stop_price: order.stopPrice,
      time_in_force: order.timeInForce,
      market_hours: order.marketHours,
      ref_id: forPlacement ? order.correlationId : undefined,
    });
  }

  // ---------------------------------------------------------------------------
  // Transport helpers
  // ---------------------------------------------------------------------------

  private assertApproval(correlationId: string, approval: OrderApproval): void {
    if (!approval || approval.correlationId !== correlationId) {
      throw new OrderValidationError(
        "placement blocked: missing or mismatched risk approval",
        correlationId,
      );
    }
  }

  /** Read call with bounded backoff retry on transient failure. */
  private async read(name: string, args: Record<string, unknown>): Promise<BrokerResult> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.readRetries; attempt++) {
      try {
        const result = (await this.client.callTool({
          name,
          arguments: args,
        })) as RawToolResult;
        return this.normalize(result);
      } catch (err) {
        lastErr = err;
        if (attempt < this.readRetries) {
          await delay(this.readBackoffMs * (attempt + 1));
        }
      }
    }
    throw lastErr;
  }

  /** Write call — single attempt, never auto-retried (avoids double execution). */
  private async write(name: string, args: Record<string, unknown>): Promise<BrokerResult> {
    const result = (await this.client.callTool({
      name,
      arguments: args,
    })) as RawToolResult;
    return this.normalize(result);
  }

  /** Folds an MCP tool result into a BrokerResult with a parsed payload. */
  private normalize(result: RawToolResult): BrokerResult {
    const isError = result.isError === true;
    if (result.structuredContent !== undefined) {
      return { data: unwrapEnvelope(result.structuredContent), isError };
    }
    const text = result.content?.find((c) => c.type === "text")?.text;
    if (text !== undefined) {
      try {
        return { data: unwrapEnvelope(JSON.parse(text)), isError };
      } catch {
        return { data: text, isError, text };
      }
    }
    return { data: null, isError };
  }
}

/**
 * Robinhood MCP tool results wrap the payload as `{ data, guide }`, where
 * `guide` is a presentation hint. Unwrap to the `data` payload so downstream
 * parsers see the real shape (e.g. `{ accounts: [...] }`).
 */
function unwrapEnvelope(payload: unknown): unknown {
  if (
    typeof payload === "object" &&
    payload !== null &&
    !Array.isArray(payload) &&
    "data" in payload &&
    "guide" in payload
  ) {
    return (payload as Record<string, unknown>).data;
  }
  return payload;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
