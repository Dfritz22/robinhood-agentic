/**
 * ExecutionService — the control-loop step that turns an Intent into a placed
 * (or simulated) order and feeds the fill back into state (docs/DESIGN.md §4).
 *
 * Flow, per approval mode:
 *   evaluate() -> reject | approve
 *   approve -> bind agentic account -> review_* -> [manual: confirm] -> place_*
 *   place -> update daily notional + position value from the fill
 *
 * The risk module is the sole authority: this service never sizes or overrides
 * a decision. It only sequences review/confirm/place and records the outcome.
 * The same code path runs in paper and live modes — only the injected
 * BrokerClient differs.
 */

import type { EquityOrder, Intent, MarketSnapshot, Rejection } from "../core/models.js";
import { parseMoneyToCents } from "../core/money.js";
import type { BrokerClient, BrokerResult, ReviewResult } from "../mcp/brokerClient.js";
import type { RiskLimits } from "../config/riskConfig.js";
import { AgentState } from "../state/agentState.js";
import type { Journal, JournalEventType, JournalInput } from "../journal/journal.js";
import { parseFillFromOrder, findOrderRecord, type ParsedFill } from "../ingestion/fillEvent.js";
import {
  evaluate,
  type ReasonCode,
  type RiskCheckResult,
} from "../risk/riskModule.js";

/** Human-in-the-loop confirmation, required in `manual` mode. */
export type ConfirmFn = (ctx: {
  order: EquityOrder;
  review: ReviewResult;
}) => Promise<boolean>;

export interface ExecutionServiceOptions {
  /** Required in `manual` mode: prompts a human before every placement. */
  confirm?: ConfirmFn;
  /** Optional append-only audit log; every stage is recorded when present. */
  journal?: Journal;
  /** Post-place settlement re-read; disabled (attempts 0) unless configured. */
  settlement?: SettlementOptions;
}

/**
 * A place response reports no execution (state "unconfirmed", empty executions);
 * the real fill lands ~1s later. When enabled, re-read get_equity_orders a few
 * times to book the REAL fill instead of the assumed snapshot price. Left off by
 * default so paper/sim paths (and tests) stay synchronous and deterministic.
 */
export interface SettlementOptions {
  /** Number of get_equity_orders re-reads before giving up. 0 disables. */
  attempts?: number;
  /** Delay between re-reads, in ms. */
  delayMs?: number;
  /** Injectable sleep for determinism in tests; defaults to real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

const TERMINAL_STATES = new Set(["filled", "cancelled", "canceled", "rejected", "failed"]);

function orderIdOf(data: unknown): string | undefined {
  const order = findOrderRecord(data);
  const id = order?.id ?? order?.order_id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

export type SubmitResult =
  | { status: "rejected"; rejection: Rejection & { reasonCode: ReasonCode }; trace: RiskCheckResult[] }
  | { status: "review_failed"; review: ReviewResult; trace: RiskCheckResult[] }
  | { status: "declined"; review: ReviewResult; trace: RiskCheckResult[] }
  | { status: "place_failed"; review: ReviewResult; placement: BrokerResult; trace: RiskCheckResult[] }
  | {
      status: "placed";
      review: ReviewResult;
      placement: BrokerResult;
      filledNotionalCents: bigint;
      realizedPnlCents: bigint;
      trace: RiskCheckResult[];
    };

export class ExecutionService {
  private readonly confirm?: ConfirmFn;
  private readonly journal?: Journal;
  private readonly settleAttempts: number;
  private readonly settleDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly broker: BrokerClient,
    private readonly state: AgentState,
    private readonly limits: RiskLimits,
    private readonly accountNumber: string,
    options: ExecutionServiceOptions = {},
  ) {
    this.confirm = options.confirm;
    this.journal = options.journal;
    this.settleAttempts = options.settlement?.attempts ?? 0;
    this.settleDelayMs = options.settlement?.delayMs ?? 750;
    this.sleep = options.settlement?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    if (this.limits.mode === "manual" && !this.confirm) {
      throw new Error("manual mode requires a confirm callback");
    }
    if (!accountNumber) {
      throw new Error("ExecutionService requires an agentic account number");
    }
  }

  /**
   * Evaluate and (if approved) review + place a single intent. `now` is
   * injected so the whole path stays deterministic.
   */
  async submit(intent: Intent, snapshot: MarketSnapshot, now: number): Promise<SubmitResult> {
    const cid = intent.correlationId;
    this.record({ type: "intent_received", correlationId: cid, ts: now, data: { symbol: intent.symbol.toUpperCase(), side: intent.side } });

    const decision = evaluate(intent, snapshot, this.state, this.limits, now);
    if (!decision.approved) {
      this.record({ type: "risk_rejected", correlationId: cid, ts: now, data: { rejection: decision.rejection, trace: decision.trace } });
      return { status: "rejected", rejection: decision.rejection, trace: decision.trace };
    }

    // Bind the agentic account to the approved order (approval binds on
    // correlationId, so this does not invalidate it).
    const order = { ...decision.order, accountNumber: this.accountNumber };
    this.record({ type: "risk_approved", correlationId: cid, ts: now, data: { order, trace: decision.trace } });

    const review = await this.broker.reviewEquityOrder(order);
    if (review.isError) {
      this.record({ type: "review_failed", correlationId: cid, ts: now, data: { review } });
      return { status: "review_failed", review, trace: decision.trace };
    }
    this.record({ type: "order_reviewed", correlationId: cid, ts: now, data: { review } });

    if (this.limits.mode === "manual") {
      const approved = await this.confirm!({ order, review });
      if (!approved) {
        this.record({ type: "order_declined", correlationId: cid, ts: now, data: { review } });
        return { status: "declined", review, trace: decision.trace };
      }
    }

    const placement = await this.broker.placeEquityOrder(order, decision.approval);
    if (placement.isError) {
      this.record({ type: "place_failed", correlationId: cid, ts: now, data: { placement } });
      return { status: "place_failed", review, placement, trace: decision.trace };
    }
    this.record({ type: "order_placed", correlationId: cid, ts: now, data: { placement } });

    const fill = await this.applyFill(intent, order, placement, snapshot, cid, now);
    return {
      status: "placed",
      review,
      placement,
      filledNotionalCents: fill.filledNotionalCents,
      realizedPnlCents: fill.realizedPnlCents,
      trace: decision.trace,
    };
  }

  /** Update daily counters and the position ledger from a placement. */
  private async applyFill(
    intent: Intent,
    order: EquityOrder,
    placement: BrokerResult,
    snapshot: MarketSnapshot,
    correlationId: string,
    now: number,
  ): Promise<{ filledNotionalCents: bigint; realizedPnlCents: bigint }> {
    // Prefer the broker's real execution; if the place response carries none
    // yet, re-read get_equity_orders until it settles; only then assume.
    const executed =
      parseFillFromOrder(placement.data) ?? (await this.awaitSettledFill(placement, correlationId));
    let notionalCents: bigint;
    let priceCents: bigint;
    let qtyMicro: bigint;
    let fillSource: "broker" | "assumed";
    if (executed) {
      notionalCents = executed.notionalCents;
      priceCents = executed.priceCents;
      qtyMicro = executed.filledQtyMicro;
      fillSource = "broker";
    } else {
      notionalCents = order.dollarAmount ? parseMoneyToCents(order.dollarAmount) : 0n;
      priceCents = parseMoneyToCents(snapshot.last);
      qtyMicro = priceCents > 0n ? (notionalCents * 1_000_000n) / priceCents : 0n;
      fillSource = "assumed";
    }

    this.state.addDailyNotional(notionalCents);
    const symbol = intent.symbol.toUpperCase();
    const outcome = this.state.recordFill({
      symbol,
      side: intent.side,
      qtyMicro,
      notionalCents,
    });

    this.record({
      type: "fill_applied",
      correlationId,
      ts: now,
      data: {
        symbol,
        side: intent.side,
        filledNotionalCents: notionalCents,
        filledQtyMicro: qtyMicro,
        priceCents,
        fillSource,
        realizedPnlCents: outcome.realizedPnlCents,
        positionQtyMicro: outcome.positionQtyMicro,
        positionCostCents: outcome.positionCostCents,
        virtualEquityCents: this.state.virtualEquityCents(),
        dailyNotionalCents: this.state.dailyNotionalCents(),
      },
    });
    return { filledNotionalCents: notionalCents, realizedPnlCents: outcome.realizedPnlCents };
  }

  /**
   * Re-read get_equity_orders after placing until the order reports a real
   * execution (or reaches a terminal non-filled state / runs out of attempts).
   * Returns the settled fill, or undefined so the caller uses the assumed path.
   * Disabled when settlement attempts is 0 (paper/sim/tests).
   */
  private async awaitSettledFill(
    placement: BrokerResult,
    correlationId: string,
  ): Promise<ParsedFill | undefined> {
    if (this.settleAttempts <= 0) return undefined;
    const orderId = orderIdOf(placement.data);
    const query = orderId
      ? { accountNumber: this.accountNumber, orderId }
      : { accountNumber: this.accountNumber };

    let lastFill: ParsedFill | undefined;
    for (let i = 0; i < this.settleAttempts; i++) {
      await this.sleep(this.settleDelayMs);

      let listed: BrokerResult;
      try {
        listed = await this.broker.getEquityOrders(query);
      } catch {
        continue; // transient read failure; try again
      }
      if (listed.isError) continue;

      const record = findOrderRecord(listed.data);
      // Guard against a payload for some other order when we couldn't target by id.
      if (record && orderId && record.id !== orderId && record.ref_id !== correlationId) continue;

      const fill = parseFillFromOrder(listed.data);
      if (fill) lastFill = fill;

      const state = String(record?.state ?? "").toLowerCase();
      if (state === "filled") return fill ?? lastFill;
      if (TERMINAL_STATES.has(state)) return lastFill; // cancelled/rejected: no (further) fill
    }
    return lastFill;
  }

  private record<T extends JournalEventType>(event: JournalInput<T>): void {
    this.journal?.append(event);
  }
}
