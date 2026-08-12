/**
 * SimulatedBrokerClient — the paper-mode BrokerClient (docs/DESIGN.md §5.3).
 *
 * It implements the exact same interface as McpBrokerClient, so the entire risk
 * pipeline runs identically in paper and live modes — only the terminal broker
 * differs ("what is tested is what runs"). It places NO real orders: writes
 * return a deterministic simulated fill and reads return minimal mock data.
 *
 * Fill accounting (position/equity/daily counters) is intentionally NOT done
 * here — the ExecutionService owns state updates from the returned fill, using
 * the same code path in both modes.
 */

import type { EquityOrder, OptionOrder, OrderApproval } from "../core/models.js";
import {
  type BrokerClient,
  type BrokerResult,
  type EquityOrderQuery,
  type ReviewResult,
  OrderValidationError,
} from "./brokerClient.js";

export interface SimulatedBrokerClientOptions {
  /** The mock agentic account number surfaced by getAccounts(). */
  accountNumber?: string;
}

export class SimulatedBrokerClient implements BrokerClient {
  private readonly accountNumber: string;

  constructor(options: SimulatedBrokerClientOptions = {}) {
    this.accountNumber = options.accountNumber ?? "PAPER-ACCOUNT";
  }

  private ok(data: unknown): BrokerResult {
    return { data, isError: false };
  }

  // ---- Reads (mock) ----

  getAccounts(): Promise<BrokerResult> {
    return Promise.resolve(
      this.ok({
        accounts: [
          {
            account_number: this.accountNumber,
            agentic_allowed: true,
            option_level: "option_level_2",
            type: "individual",
          },
        ],
      }),
    );
  }

  getPortfolio(accountNumber: string): Promise<BrokerResult> {
    return Promise.resolve(
      this.ok({ account_number: accountNumber, simulated: true }),
    );
  }

  getEquityPositions(accountNumber: string): Promise<BrokerResult> {
    return Promise.resolve(this.ok({ account_number: accountNumber, positions: [] }));
  }

  getOptionPositions(accountNumber: string): Promise<BrokerResult> {
    return Promise.resolve(this.ok({ account_number: accountNumber, positions: [] }));
  }

  getEquityQuotes(symbols: string[]): Promise<BrokerResult> {
    return Promise.resolve(this.ok({ quotes: symbols.map((symbol) => ({ symbol })) }));
  }

  getOptionQuotes(instrumentIds: string[]): Promise<BrokerResult> {
    return Promise.resolve(this.ok({ quotes: instrumentIds.map((id) => ({ instrument_id: id })) }));
  }

  getEquityOrders(query: EquityOrderQuery): Promise<BrokerResult> {
    return Promise.resolve(this.ok({ account_number: query.accountNumber, orders: [] }));
  }

  // ---- Reviews (mock simulation) ----

  reviewEquityOrder(order: EquityOrder): Promise<ReviewResult> {
    return Promise.resolve(
      this.ok({
        simulated: true,
        estimated_cost: order.dollarAmount ?? null,
        order: this.echoEquity(order),
        alerts: [],
      }),
    );
  }

  reviewOptionOrder(order: OptionOrder): Promise<ReviewResult> {
    return Promise.resolve(
      this.ok({ simulated: true, order: { legs: order.legs, quantity: order.quantity }, alerts: [] }),
    );
  }

  // ---- Writes (simulated fill; approval still enforced for parity) ----

  placeEquityOrder(order: EquityOrder, approval: OrderApproval): Promise<BrokerResult> {
    this.assertApproval(order.correlationId, approval);
    return Promise.resolve(
      this.ok({
        simulated: true,
        state: "filled",
        order_id: `paper-${order.correlationId}`,
        ...this.echoEquity(order),
      }),
    );
  }

  placeOptionOrder(order: OptionOrder, approval: OrderApproval): Promise<BrokerResult> {
    this.assertApproval(order.correlationId, approval);
    return Promise.resolve(
      this.ok({
        simulated: true,
        state: "filled",
        order_id: `paper-${order.correlationId}`,
        legs: order.legs,
        quantity: order.quantity,
      }),
    );
  }

  cancelEquityOrder(accountNumber: string, orderId: string): Promise<BrokerResult> {
    return Promise.resolve(this.ok({ simulated: true, account_number: accountNumber, order_id: orderId, state: "cancelled" }));
  }

  cancelOptionOrder(accountNumber: string, orderId: string): Promise<BrokerResult> {
    return Promise.resolve(this.ok({ simulated: true, account_number: accountNumber, order_id: orderId, state: "cancelled" }));
  }

  private echoEquity(order: EquityOrder): Record<string, unknown> {
    return {
      account_number: order.accountNumber,
      symbol: order.symbol,
      side: order.side,
      type: order.type,
      quantity: order.quantity ?? null,
      dollar_amount: order.dollarAmount ?? null,
    };
  }

  private assertApproval(correlationId: string, approval: OrderApproval): void {
    if (!approval || approval.correlationId !== correlationId) {
      throw new OrderValidationError(
        "paper placement blocked: missing or mismatched risk approval",
        correlationId,
      );
    }
  }
}
