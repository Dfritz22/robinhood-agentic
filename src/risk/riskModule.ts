/**
 * Risk Management Module — the heart of the system (docs/DESIGN.md §2.3, §3).
 *
 * `evaluate` turns an Intent into EITHER a fully-sized, approved EquityOrder OR
 * a Rejection, by running a fixed, deterministic, fail-closed check pipeline.
 * It is the ONLY component that mints an OrderApproval, so it is the only thing
 * that can authorize the MCP layer to place an order.
 *
 * Determinism: pure function of (Intent, MarketSnapshot, state, limits, now).
 * No randomness, no wall-clock reads — `now` is injected. All money math is
 * integer cents / basis points.
 *
 * This module contains NO strategy: it decides *whether* and *how large*, never
 * *what* or *when* to trade.
 */

import {
  type EquityOrder,
  type Intent,
  type MarketSnapshot,
  type OrderApproval,
  type Rejection,
  mintOrderApproval,
} from "../core/models.js";
import { applyBps, bigMin, formatCents, parseMoneyToCents } from "../core/money.js";
import type { RiskLimits } from "../config/riskConfig.js";
import type { RiskStateView } from "../state/agentState.js";

export type ReasonCode =
  | "HALTED"
  | "PAUSED"
  | "STALE_DATA"
  | "DATA_MISSING"
  | "SYMBOL_NOT_ALLOWED"
  | "OUTSIDE_WINDOW"
  | "DRAWDOWN_EXCEEDED"
  | "NO_POSITION"
  | "DAILY_CAP"
  | "CONCENTRATION_CAP"
  | "SIZE_BELOW_MIN"
  | "SANITY";

export interface RiskCheckResult {
  check: string;
  passed: boolean;
  detail?: string;
}

export type RiskDecision =
  | { approved: true; order: EquityOrder; approval: OrderApproval; trace: RiskCheckResult[] }
  | { approved: false; rejection: Rejection & { reasonCode: ReasonCode }; trace: RiskCheckResult[] };

/** Local time "HH:MM" for an instant in a tz — deterministic given the inputs. */
function localHHMM(epochMs: number, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(epochMs));
  const hour = parts.find((p) => p.type === "hour")?.value ?? "00";
  const minute = parts.find((p) => p.type === "minute")?.value ?? "00";
  // Intl may emit "24" for midnight in some environments; normalize to "00".
  return `${hour === "24" ? "00" : hour}:${minute}`;
}

/**
 * Evaluate an intent against the deterministic risk envelope. Returns an
 * approved, sized order (with its approval token) or a coded rejection. Every
 * check — pass or fail — is recorded in `trace` for the audit log.
 */
export function evaluate(
  intent: Intent,
  snapshot: MarketSnapshot,
  state: RiskStateView,
  limits: RiskLimits,
  now: number,
): RiskDecision {
  const trace: RiskCheckResult[] = [];

  const pass = (check: string, detail?: string): void => {
    trace.push({ check, passed: true, detail });
  };
  const reject = (
    check: string,
    reasonCode: ReasonCode,
    detail: string,
  ): RiskDecision => {
    trace.push({ check, passed: false, detail });
    return {
      approved: false,
      rejection: { reasonCode, detail, correlationId: intent.correlationId },
      trace,
    };
  };

  // A risk-reducing sell (closing/reducing a held position) lowers exposure, so
  // per §3.4 it MAY proceed through the pause/drawdown gates that block new risk.
  const symbol = intent.symbol.toUpperCase();
  const heldCents = state.positionValueCents(symbol);
  const isRiskReducingSell = intent.side === "sell" && heldCents > 0n;

  // 1. Kill-switch / pause state. HALTED is absolute; PAUSED still permits an
  // opt-in risk-reducing sell.
  if (state.runState === "HALTED") {
    return reject("run_state", "HALTED", "agent is HALTED");
  }
  if (state.runState === "PAUSED") {
    if (limits.allowRiskReducingWhenPaused && isRiskReducingSell) {
      pass("run_state", "PAUSED (risk-reducing sell permitted)");
    } else {
      return reject("run_state", "PAUSED", "agent is PAUSED");
    }
  } else {
    pass("run_state", "RUNNING");
  }

  // 2. Data freshness.
  if (snapshot.symbol.toUpperCase() !== intent.symbol.toUpperCase()) {
    return reject("data_symbol_match", "DATA_MISSING", "snapshot symbol mismatch");
  }
  const age = now - snapshot.receivedAt;
  if (age < 0 || age > limits.maxQuoteAgeMs) {
    return reject("data_freshness", "STALE_DATA", `quote age ${age}ms exceeds ${limits.maxQuoteAgeMs}ms`);
  }
  pass("data_freshness", `age ${age}ms`);

  let priceCents: bigint;
  try {
    priceCents = parseMoneyToCents(snapshot.last);
  } catch {
    return reject("data_price", "DATA_MISSING", `unparseable last price "${snapshot.last}"`);
  }
  if (priceCents <= 0n) {
    return reject("data_price", "DATA_MISSING", "non-positive last price");
  }
  pass("data_price", formatCents(priceCents));

  // 3. Symbol allow-list.
  if (!limits.symbolAllowList.includes(symbol)) {
    return reject("symbol_allow_list", "SYMBOL_NOT_ALLOWED", `${symbol} not on allow-list`);
  }
  pass("symbol_allow_list", symbol);

  // 4. Trading-window check.
  if (limits.tradingWindow) {
    const { start, end, tz } = limits.tradingWindow;
    const localTime = localHHMM(now, tz);
    if (localTime < start || localTime > end) {
      return reject("trading_window", "OUTSIDE_WINDOW", `local ${localTime} ${tz} outside ${start}-${end}`);
    }
    pass("trading_window", `${localTime} ${tz}`);
  } else {
    pass("trading_window", "disabled");
  }

  const equity = state.virtualEquityCents();

  // 5. Drawdown check (gates before sizing). A risk-reducing sell is exempt:
  // the gate exists to stop NEW risk, not to block cutting existing exposure.
  const hwm = state.highWaterMarkCents();
  if (hwm > 0n) {
    const drawdownBps = ((hwm - equity) * 10000n) / hwm;
    if (drawdownBps >= limits.maxDrawdownPctBps) {
      if (isRiskReducingSell) {
        pass("drawdown", `${drawdownBps}bps — bypassed for risk-reducing sell`);
      } else {
        return reject(
          "drawdown",
          "DRAWDOWN_EXCEEDED",
          `drawdown ${drawdownBps}bps >= ${limits.maxDrawdownPctBps}bps`,
        );
      }
    } else {
      pass("drawdown", `${drawdownBps}bps`);
    }
  } else {
    pass("drawdown", "no high-water mark");
  }

  // 6. Position sizing with loss-scaling.
  let effectiveFractionBps = limits.baseRiskFractionBps;
  if (limits.lossScaling.enabled) {
    const losses = BigInt(state.consecutiveLosses());
    const reductionBps = bigMin(
      limits.lossScaling.reductionPerLossBps * losses,
      limits.lossScaling.maxReductionBps,
    );
    effectiveFractionBps = applyBps(limits.baseRiskFractionBps, 10000n - reductionBps);
    pass("loss_scaling", `losses=${losses} reduction=${reductionBps}bps fraction=${effectiveFractionBps}bps`);
  } else {
    pass("loss_scaling", "disabled");
  }

  let sizeCents = applyBps(equity, effectiveFractionBps);
  pass("base_size", `${formatCents(sizeCents)} (equity ${formatCents(equity)} * ${effectiveFractionBps}bps)`);

  // 7. Per-order cap.
  if (sizeCents > limits.maxOrderNotionalCents) {
    sizeCents = limits.maxOrderNotionalCents;
    pass("per_order_cap", `clamped to ${formatCents(sizeCents)}`);
  } else {
    pass("per_order_cap", `within ${formatCents(limits.maxOrderNotionalCents)}`);
  }

  // 8. Position concentration cap.
  const currentPosition = heldCents;
  if (intent.side === "buy") {
    const maxPosition = applyBps(equity, limits.maxPositionPctBps);
    const headroom = maxPosition - currentPosition;
    if (headroom <= 0n) {
      return reject(
        "concentration_cap",
        "CONCENTRATION_CAP",
        `position ${formatCents(currentPosition)} at/over cap ${formatCents(maxPosition)}`,
      );
    }
    sizeCents = bigMin(sizeCents, headroom);
    pass("concentration_cap", `headroom ${formatCents(headroom)}`);
  } else {
    // Sells reduce exposure; you can sell at most what you hold.
    if (currentPosition <= 0n) {
      return reject("concentration_cap", "NO_POSITION", `no ${symbol} position to sell`);
    }
    sizeCents = bigMin(sizeCents, currentPosition);
    pass("concentration_cap", `sell up to ${formatCents(currentPosition)}`);
  }

  // 9. Daily notional cap.
  const dailyRemaining = limits.maxDailyNotionalCents - state.dailyNotionalCents();
  if (dailyRemaining <= 0n) {
    return reject("daily_cap", "DAILY_CAP", "daily notional cap reached");
  }
  sizeCents = bigMin(sizeCents, dailyRemaining);
  pass("daily_cap", `remaining ${formatCents(dailyRemaining)}`);

  // 10. Minimum-size floor: a clamp below the minimum rejects (never rounds up).
  if (sizeCents < limits.minOrderNotionalCents) {
    return reject(
      "min_size",
      "SIZE_BELOW_MIN",
      `sized ${formatCents(sizeCents)} < min ${formatCents(limits.minOrderNotionalCents)}`,
    );
  }
  pass("min_size", formatCents(sizeCents));

  // 11. Sanity bounds.
  if (sizeCents <= 0n) {
    return reject("sanity", "SANITY", "non-positive size");
  }
  pass("sanity", "ok");

  // Approved: build the sized order and mint the risk-gate approval.
  const order: EquityOrder = {
    accountNumber: "", // bound by the execution layer to the agentic account.
    symbol,
    side: intent.side,
    type: "market",
    dollarAmount: formatCents(sizeCents),
    timeInForce: "gfd",
    marketHours: "regular_hours",
    correlationId: intent.correlationId,
  };
  const approval = mintOrderApproval(
    intent.correlationId,
    trace.map((t) => t.check),
  );
  return { approved: true, order, approval, trace };
}
