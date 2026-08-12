import { test } from "node:test";
import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { evaluate } from "./riskModule.js";
import {
  DEFAULT_RAW_CONFIG,
  normalizeRiskConfig,
  type RawRiskConfig,
  type RiskLimits,
} from "../config/riskConfig.js";
import { AgentState } from "../state/agentState.js";
import { parseMoneyToCents } from "../core/money.js";
import { mintOrderApproval, type Intent, type MarketSnapshot } from "../core/models.js";
import { McpBrokerClient } from "../mcp/mcpBrokerClient.js";
import { OrderValidationError } from "../mcp/brokerClient.js";

// A fixed instant that is 10:00 in America/New_York (within the default window).
const NOW = Date.parse("2026-08-10T14:00:00Z");

function cfg(overrides: Partial<RawRiskConfig["risk"]> = {}): RiskLimits {
  return normalizeRiskConfig({
    ...DEFAULT_RAW_CONFIG,
    risk: { ...DEFAULT_RAW_CONFIG.risk, ...overrides },
  });
}

function snapshot(symbol = "AAPL"): MarketSnapshot {
  return { symbol, last: "200.00", receivedAt: NOW - 100, source: "test" };
}

function intent(overrides: Partial<Intent> = {}): Intent {
  return { symbol: "AAPL", side: "buy", correlationId: "cid-1", timestamp: NOW, ...overrides };
}

test("config normalization rejects out-of-range fractions", () => {
  assert.throws(() => cfg({ base_risk_fraction: 1.5 }));
  assert.throws(() => cfg({ max_position_pct: 0 }));
});

test("happy path: sizes to base_risk_fraction of virtual equity", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const decision = evaluate(intent(), snapshot(), state, cfg(), NOW);
  assert.equal(decision.approved, true);
  if (!decision.approved) return;
  assert.equal(decision.order.dollarAmount, "100.00"); // 1% of $10,000
  assert.equal(decision.order.type, "market");
  assert.equal(decision.approval.correlationId, "cid-1");
});

test("per-order cap clamps size", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  // 5% of $10,000 = $500, clamped to $250 cap.
  const decision = evaluate(intent(), snapshot(), state, cfg({ base_risk_fraction: 0.05 }), NOW);
  assert.equal(decision.approved && decision.order.dollarAmount, "250.00");
});

test("loss-scaling shrinks size after consecutive losses", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.recordRealizedResult(false);
  state.recordRealizedResult(false); // 2 losses * 0.25 = 0.5 reduction
  const decision = evaluate(intent(), snapshot(), state, cfg(), NOW);
  // effective fraction 0.01 * (1 - 0.5) = 0.005 -> $50
  assert.equal(decision.approved && decision.order.dollarAmount, "50.00");
});

test("concentration cap limits and can reject", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.setPositionValue("AAPL", parseMoneyToCents("950.00")); // cap is 10% = $1,000
  const clamped = evaluate(intent(), snapshot(), state, cfg(), NOW);
  assert.equal(clamped.approved && clamped.order.dollarAmount, "50.00"); // headroom $50

  state.setPositionValue("AAPL", parseMoneyToCents("1000.00"));
  const rejected = evaluate(intent(), snapshot(), state, cfg(), NOW);
  assert.equal(rejected.approved, false);
  if (!rejected.approved) assert.equal(rejected.rejection.reasonCode, "CONCENTRATION_CAP");
});

test("daily notional cap limits remaining size", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.addDailyNotional(parseMoneyToCents("980.00")); // $1,000 cap -> $20 left
  const decision = evaluate(intent(), snapshot(), state, cfg(), NOW);
  assert.equal(decision.approved && decision.order.dollarAmount, "20.00");
});

test("size below minimum is rejected, never rounded up", () => {
  const state = new AgentState(parseMoneyToCents("50.00")); // 1% = $0.50 < $1 min
  const decision = evaluate(intent(), snapshot(), state, cfg(), NOW);
  assert.equal(decision.approved, false);
  if (!decision.approved) assert.equal(decision.rejection.reasonCode, "SIZE_BELOW_MIN");
});

test("drawdown beyond threshold rejects", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.setVirtualEquity(parseMoneyToCents("8000.00")); // 20% drawdown > 15%
  const decision = evaluate(intent(), snapshot(), state, cfg(), NOW);
  assert.equal(decision.approved, false);
  if (!decision.approved) assert.equal(decision.rejection.reasonCode, "DRAWDOWN_EXCEEDED");
});

test("stale data rejects", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const stale: MarketSnapshot = { ...snapshot(), receivedAt: NOW - 10000 };
  const decision = evaluate(intent(), stale, state, cfg(), NOW);
  assert.equal(decision.approved, false);
  if (!decision.approved) assert.equal(decision.rejection.reasonCode, "STALE_DATA");
});

test("symbol not on allow-list rejects", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const decision = evaluate(intent({ symbol: "TSLA" }), snapshot("TSLA"), state, cfg(), NOW);
  assert.equal(decision.approved, false);
  if (!decision.approved) assert.equal(decision.rejection.reasonCode, "SYMBOL_NOT_ALLOWED");
});

test("outside trading window rejects", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const midnightUtc = Date.parse("2026-08-10T00:00:00Z"); // 20:00 prev day ET
  const decision = evaluate(intent(), { ...snapshot(), receivedAt: midnightUtc - 100 }, state, cfg(), midnightUtc);
  assert.equal(decision.approved, false);
  if (!decision.approved) assert.equal(decision.rejection.reasonCode, "OUTSIDE_WINDOW");
});

test("PAUSED and HALTED states reject", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.setRunState("PAUSED");
  const paused = evaluate(intent(), snapshot(), state, cfg(), NOW);
  assert.equal(paused.approved === false && paused.rejection.reasonCode, "PAUSED");

  state.setRunState("HALTED");
  const halted = evaluate(intent(), snapshot(), state, cfg(), NOW);
  assert.equal(halted.approved === false && halted.rejection.reasonCode, "HALTED");
});

test("PAUSED permits an opt-in risk-reducing sell of a held position", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.setPositionValue("AAPL", parseMoneyToCents("300.00"));
  state.setRunState("PAUSED");
  const limits = cfg({ allow_risk_reducing_when_paused: true });

  const sell = evaluate(intent({ side: "sell" }), snapshot(), state, limits, NOW);
  assert.equal(sell.approved, true);

  // A buy is still blocked while PAUSED, even with the flag on.
  const buy = evaluate(intent({ side: "buy" }), snapshot(), state, limits, NOW);
  assert.equal(buy.approved === false && buy.rejection.reasonCode, "PAUSED");
});

test("PAUSED sell is still blocked when the flag is off (default)", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.setPositionValue("AAPL", parseMoneyToCents("300.00"));
  state.setRunState("PAUSED");
  const sell = evaluate(intent({ side: "sell" }), snapshot(), state, cfg(), NOW);
  assert.equal(sell.approved === false && sell.rejection.reasonCode, "PAUSED");
});

test("HALTED blocks even a risk-reducing sell (absolute)", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.setPositionValue("AAPL", parseMoneyToCents("300.00"));
  state.setRunState("HALTED");
  const sell = evaluate(
    intent({ side: "sell" }),
    snapshot(),
    state,
    cfg({ allow_risk_reducing_when_paused: true }),
    NOW,
  );
  assert.equal(sell.approved === false && sell.rejection.reasonCode, "HALTED");
});

test("a risk-reducing sell bypasses the drawdown gate", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.setPositionValue("AAPL", parseMoneyToCents("300.00"));
  state.setVirtualEquity(parseMoneyToCents("8000.00")); // 20% drawdown > 15%

  // A buy is rejected by the drawdown gate...
  const buy = evaluate(intent(), snapshot(), state, cfg(), NOW);
  assert.equal(buy.approved === false && buy.rejection.reasonCode, "DRAWDOWN_EXCEEDED");

  // ...but a sell that reduces the position proceeds (cutting risk is never gated).
  const sell = evaluate(intent({ side: "sell" }), snapshot(), state, cfg(), NOW);
  assert.equal(sell.approved, true);
});

test("evaluate is deterministic for identical inputs", () => {
  const s1 = new AgentState(parseMoneyToCents("10000.00"));
  const s2 = new AgentState(parseMoneyToCents("10000.00"));
  const d1 = evaluate(intent(), snapshot(), s1, cfg(), NOW);
  const d2 = evaluate(intent(), snapshot(), s2, cfg(), NOW);
  assert.deepEqual(
    d1.approved && d1.order,
    d2.approved && d2.order,
  );
});

test("broker refuses to place with a mismatched approval (risk-gate seam)", async () => {
  const calls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
  const fakeClient = {
    callTool: async (req: { name: string; arguments?: Record<string, unknown> }) => {
      calls.push(req);
      return { content: [{ type: "text", text: '{"ok":true}' }] };
    },
  } as unknown as Client;
  const broker = new McpBrokerClient(fakeClient);

  const state = new AgentState(parseMoneyToCents("10000.00"));
  const decision = evaluate(intent(), snapshot(), state, cfg(), NOW);
  assert.equal(decision.approved, true);
  if (!decision.approved) return;

  // The execution layer binds the agentic account before placing.
  const order = { ...decision.order, accountNumber: "ACCT-1" };

  // A forged approval for a different correlationId must be refused locally.
  const forged = mintOrderApproval("other-cid", []);
  await assert.rejects(
    () => broker.placeEquityOrder(order, forged),
    OrderValidationError,
  );
  assert.equal(calls.length, 0, "no wire call on a rejected approval");

  // The genuine approval places exactly one order carrying ref_id.
  await broker.placeEquityOrder(order, decision.approval);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.name, "place_equity_order");
  assert.equal(calls[0]?.arguments?.ref_id, "cid-1");
});
