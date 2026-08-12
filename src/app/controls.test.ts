import { test } from "node:test";
import assert from "node:assert/strict";
import {
  killSwitch,
  enforceDrawdownPause,
  parseWorkingOrders,
} from "./controls.js";
import { AgentState } from "../state/agentState.js";
import { InMemoryJournal } from "../journal/journal.js";
import { DEFAULT_RAW_CONFIG, normalizeRiskConfig } from "../config/riskConfig.js";
import { parseMoneyToCents } from "../core/money.js";
import type { BrokerClient, BrokerResult } from "../mcp/brokerClient.js";

const NOW = 1_770_000_000_000;
const LIMITS = normalizeRiskConfig(DEFAULT_RAW_CONFIG); // max_drawdown_pct 0.15

/** Broker stub for orders + cancellations. */
function ordersBroker(
  orders: unknown,
  opts: { listError?: boolean; cancelErrors?: Set<string> } = {},
): { broker: BrokerClient; cancelled: string[] } {
  const cancelled: string[] = [];
  const broker = new Proxy({} as BrokerClient, {
    get(_t, prop) {
      if (prop === "getEquityOrders") {
        return (): Promise<BrokerResult> =>
          Promise.resolve({ data: orders, isError: opts.listError ?? false });
      }
      if (prop === "cancelEquityOrder") {
        return (_acct: string, orderId: string): Promise<BrokerResult> => {
          cancelled.push(orderId);
          return Promise.resolve({ data: {}, isError: opts.cancelErrors?.has(orderId) ?? false });
        };
      }
      return () => Promise.reject(new Error(`unexpected call: ${String(prop)}`));
    },
  });
  return { broker, cancelled };
}

test("parseWorkingOrders keeps only cancellable states", () => {
  const parsed = parseWorkingOrders({
    orders: [
      { id: "o1", state: "confirmed" },
      { id: "o2", state: "filled" },
      { order_id: "o3", status: "queued" },
      { id: "o4", state: "cancelled" },
      { state: "confirmed" },
    ],
  });
  assert.deepEqual(parsed.map((o) => o.orderId).sort(), ["o1", "o3"]);
});

test("killSwitch halts, cancels working orders, and journals the transition", async () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const journal = new InMemoryJournal();
  const { broker, cancelled } = ordersBroker({
    orders: [
      { id: "o1", state: "confirmed" },
      { id: "o2", state: "queued" },
      { id: "o3", state: "filled" },
    ],
  });

  const report = await killSwitch({ state, broker, accountNumber: "A1", now: NOW, journal });
  assert.equal(report.halted, true);
  assert.equal(state.runState, "HALTED");
  assert.deepEqual(report.cancelled.sort(), ["o1", "o2"]);
  assert.deepEqual(cancelled.sort(), ["o1", "o2"]);
  assert.deepEqual(journal.read().map((r) => r.type), ["run_state_changed"]);
});

test("killSwitch reports cancellation failures without aborting the halt", async () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const { broker } = ordersBroker(
    { orders: [{ id: "o1", state: "confirmed" }, { id: "o2", state: "queued" }] },
    { cancelErrors: new Set(["o2"]) },
  );
  const report = await killSwitch({ state, broker, accountNumber: "A1", now: NOW });
  assert.equal(state.runState, "HALTED");
  assert.deepEqual(report.cancelled, ["o1"]);
  assert.deepEqual(report.failed, ["o2"]);
});

test("killSwitch is idempotent-ish: HALTED again does not re-journal", async () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.setRunState("HALTED");
  const journal = new InMemoryJournal();
  const { broker } = ordersBroker({ orders: [] });
  await killSwitch({ state, broker, accountNumber: "A1", now: NOW, journal });
  assert.equal(journal.read().length, 0);
});

test("enforceDrawdownPause pauses when drawdown breaches threshold", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const journal = new InMemoryJournal();
  // Drop equity 20% below the HWM (threshold is 15%).
  state.setVirtualEquity(parseMoneyToCents("8000.00"));
  const paused = enforceDrawdownPause({ state, limits: LIMITS, now: NOW, journal });
  assert.equal(paused, true);
  assert.equal(state.runState, "PAUSED");
  assert.deepEqual(journal.read().map((r) => r.type), ["run_state_changed"]);
});

test("enforceDrawdownPause does nothing within the threshold", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.setVirtualEquity(parseMoneyToCents("9000.00")); // 10% < 15%
  const paused = enforceDrawdownPause({ state, limits: LIMITS, now: NOW });
  assert.equal(paused, false);
  assert.equal(state.runState, "RUNNING");
});

test("enforceDrawdownPause is a no-op when not RUNNING", () => {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.setRunState("HALTED");
  state.setVirtualEquity(parseMoneyToCents("5000.00"));
  assert.equal(enforceDrawdownPause({ state, limits: LIMITS, now: NOW }), false);
  assert.equal(state.runState, "HALTED");
});
