import { test } from "node:test";
import assert from "node:assert/strict";
import { ExecutionService } from "./executionService.js";
import { parseAgenticAccount, resolveAgenticAccount } from "./accounts.js";
import { SimulatedBrokerClient } from "../mcp/simulatedBrokerClient.js";
import { AgentState } from "../state/agentState.js";
import { DEFAULT_RAW_CONFIG, normalizeRiskConfig, type RawRiskConfig } from "../config/riskConfig.js";
import { parseMoneyToCents, formatCents } from "../core/money.js";
import type { Intent, MarketSnapshot } from "../core/models.js";

const NOW = Date.parse("2026-08-10T14:00:00Z"); // 10:00 ET, inside default window

function cfg(mode: RawRiskConfig["mode"] = "paper"): ReturnType<typeof normalizeRiskConfig> {
  return normalizeRiskConfig({ ...DEFAULT_RAW_CONFIG, mode });
}

function snapshot(symbol = "AAPL"): MarketSnapshot {
  return { symbol, last: "200.00", receivedAt: NOW - 100, source: "test" };
}

function intent(overrides: Partial<Intent> = {}): Intent {
  return { symbol: "AAPL", side: "buy", correlationId: "cid-1", timestamp: NOW, ...overrides };
}

test("parseAgenticAccount picks the agentic_allowed account", () => {
  const data = {
    accounts: [
      { account_number: "A1", agentic_allowed: false },
      { account_number: "A2", agentic_allowed: true, option_level: "option_level_2" },
    ],
  };
  const acct = parseAgenticAccount(data);
  assert.equal(acct.accountNumber, "A2");
  assert.equal(acct.optionLevel, "option_level_2");
});

test("parseAgenticAccount fails closed when none/many", () => {
  assert.throws(() => parseAgenticAccount({ accounts: [{ account_number: "A1", agentic_allowed: false }] }));
  assert.throws(() =>
    parseAgenticAccount({
      accounts: [
        { account_number: "A1", agentic_allowed: true },
        { account_number: "A2", agentic_allowed: true },
      ],
    }),
  );
});

test("resolveAgenticAccount reads the simulated broker", async () => {
  const acct = await resolveAgenticAccount(new SimulatedBrokerClient({ accountNumber: "PAPER-1" }));
  assert.equal(acct.accountNumber, "PAPER-1");
});

test("paper submit: approves, places, and updates state", async () => {
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const svc = new ExecutionService(broker, state, cfg(), "PAPER-1");

  const result = await svc.submit(intent(), snapshot(), NOW);
  assert.equal(result.status, "placed");
  if (result.status !== "placed") return;

  assert.equal(formatCents(result.filledNotionalCents), "100.00");
  assert.equal(formatCents(state.dailyNotionalCents()), "100.00");
  assert.equal(formatCents(state.positionValueCents("AAPL")), "100.00");
});

test("broker-reported fill overrides the assumed snapshot price", async () => {
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  // Broker fills 0.5 shares at $210 (vs the $200 snapshot last) => $105 executed.
  const spy = new Proxy(broker, {
    get(target, prop, receiver) {
      if (prop === "placeEquityOrder") {
        return async () =>
          ({ data: { state: "filled", cumulative_quantity: "0.5", average_price: "210.00" }, isError: false });
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const svc = new ExecutionService(spy, state, cfg(), "PAPER-1");

  const result = await svc.submit(intent(), snapshot(), NOW);
  assert.equal(result.status, "placed");
  if (result.status !== "placed") return;

  // Real executed value ($105), not the assumed $100 from the sized notional.
  assert.equal(formatCents(result.filledNotionalCents), "105.00");
  assert.equal(formatCents(state.dailyNotionalCents()), "105.00");
  assert.equal(formatCents(state.positionValueCents("AAPL")), "105.00");
});

test("settlement re-read books the real fill when the place response has none", async () => {
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  let polls = 0;
  // Place returns an unconfirmed order (no fill); the fill lands on the 2nd poll.
  const spy = new Proxy(broker, {
    get(target, prop, receiver) {
      if (prop === "placeEquityOrder") {
        return async () =>
          ({ data: { order: { id: "OID-1", state: "unconfirmed", executions: [] } }, isError: false });
      }
      if (prop === "getEquityOrders") {
        return async () => {
          polls++;
          if (polls < 2) {
            return { data: { orders: [{ id: "OID-1", state: "unconfirmed", executions: [] }] }, isError: false };
          }
          return {
            data: {
              orders: [
                {
                  id: "OID-1",
                  state: "filled",
                  cumulative_quantity: "0.5",
                  average_price: "210.00",
                  executions: [{ quantity: "0.5", price: "210.00" }],
                },
              ],
            },
            isError: false,
          };
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const svc = new ExecutionService(spy, state, cfg(), "PAPER-1", {
    settlement: { attempts: 5, delayMs: 0, sleep: async () => {} },
  });

  const result = await svc.submit(intent(), snapshot(), NOW);
  assert.equal(result.status, "placed");
  if (result.status !== "placed") return;

  assert.ok(polls >= 2, "should poll until the order settles");
  // $105 from the settled re-read, not the assumed $100 sized notional.
  assert.equal(formatCents(result.filledNotionalCents), "105.00");
  assert.equal(formatCents(state.positionValueCents("AAPL")), "105.00");
});

test("no settlement (attempts 0): unconfirmed place falls back to the assumed price", async () => {
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  let polls = 0;
  const spy = new Proxy(broker, {
    get(target, prop, receiver) {
      if (prop === "placeEquityOrder") {
        return async () =>
          ({ data: { order: { id: "OID-1", state: "unconfirmed", executions: [] } }, isError: false });
      }
      if (prop === "getEquityOrders") {
        return async () => { polls++; return (target as any).getEquityOrders(); };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const svc = new ExecutionService(spy, state, cfg(), "PAPER-1"); // settlement off by default

  const result = await svc.submit(intent(), snapshot(), NOW);
  assert.equal(result.status, "placed");
  if (result.status !== "placed") return;
  assert.equal(polls, 0, "must not re-read when settlement is disabled");
  assert.equal(formatCents(result.filledNotionalCents), "100.00"); // assumed
});

test("successive submits accumulate daily notional and reduce headroom", async () => {
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const svc = new ExecutionService(broker, state, cfg(), "PAPER-1");

  await svc.submit(intent({ correlationId: "c1" }), snapshot(), NOW);
  await svc.submit(intent({ correlationId: "c2" }), snapshot(), NOW);
  // Two $100 buys: daily $200, AAPL position value $200.
  assert.equal(formatCents(state.dailyNotionalCents()), "200.00");
  assert.equal(formatCents(state.positionValueCents("AAPL")), "200.00");
});

test("rejected intent never reaches review or placement", async () => {
  let reviews = 0;
  let places = 0;
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  const spy = new Proxy(broker, {
    get(target, prop, receiver) {
      if (prop === "reviewEquityOrder") return (...args: unknown[]) => { reviews++; return (target as any).reviewEquityOrder(...args); };
      if (prop === "placeEquityOrder") return (...args: unknown[]) => { places++; return (target as any).placeEquityOrder(...args); };
      return Reflect.get(target, prop, receiver);
    },
  });
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const svc = new ExecutionService(spy, state, cfg(), "PAPER-1");

  const result = await svc.submit(intent({ symbol: "TSLA" }), snapshot("TSLA"), NOW);
  assert.equal(result.status, "rejected");
  if (result.status === "rejected") assert.equal(result.rejection.reasonCode, "SYMBOL_NOT_ALLOWED");
  assert.equal(reviews, 0);
  assert.equal(places, 0);
});

test("manual mode: a declined confirmation does not place", async () => {
  let places = 0;
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  const spy = new Proxy(broker, {
    get(target, prop, receiver) {
      if (prop === "placeEquityOrder") return (...args: unknown[]) => { places++; return (target as any).placeEquityOrder(...args); };
      return Reflect.get(target, prop, receiver);
    },
  });
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const svc = new ExecutionService(spy, state, cfg("manual"), "PAPER-1", {
    confirm: async () => false,
  });

  const result = await svc.submit(intent(), snapshot(), NOW);
  assert.equal(result.status, "declined");
  assert.equal(places, 0);
  assert.equal(state.dailyNotionalCents(), 0n);
});

test("manual mode requires a confirm callback", () => {
  const broker = new SimulatedBrokerClient();
  const state = new AgentState(parseMoneyToCents("10000.00"));
  assert.throws(() => new ExecutionService(broker, state, cfg("manual"), "PAPER-1"));
});
