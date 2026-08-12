import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentRunner } from "./agentRunner.js";
import { SimulatedBrokerClient } from "../mcp/simulatedBrokerClient.js";
import { StaticQuoteProvider } from "../ingestion/quoteProvider.js";
import { InMemoryJournal } from "../journal/journal.js";
import { AgentState } from "../state/agentState.js";
import { DEFAULT_RAW_CONFIG, normalizeRiskConfig, type RawRiskConfig } from "../config/riskConfig.js";
import { parseMoneyToCents, formatCents } from "../core/money.js";
import type { Intent } from "../core/models.js";

const NOW = Date.parse("2026-08-10T14:00:00Z"); // 10:00 ET, inside default window

function limits(mode: RawRiskConfig["mode"] = "paper") {
  return normalizeRiskConfig({ ...DEFAULT_RAW_CONFIG, mode });
}

function intent(overrides: Partial<Intent> = {}): Intent {
  return { symbol: "AAPL", side: "buy", correlationId: "cid-1", timestamp: NOW, ...overrides };
}

function build(opts: { quotesFor?: Record<string, { last: string }>; mode?: RawRiskConfig["mode"] } = {}) {
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  const quotes = new StaticQuoteProvider(opts.quotesFor ?? { AAPL: { last: "200.00" } });
  const journal = new InMemoryJournal();
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const runner = new AgentRunner({
    broker,
    quotes,
    journal,
    state,
    limits: limits(opts.mode),
    accountNumber: "PAPER-1",
    clock: () => NOW,
  });
  return { broker, quotes, journal, state, runner };
}

test("runner fetches a quote and places through the risk-gated path", async () => {
  const { runner, state, journal } = build();
  const result = await runner.submit(intent());
  assert.equal(result.status, "placed");
  assert.equal(formatCents(state.positionValueCents("AAPL")), "100.00");
  assert.deepEqual(journal.read().map((r) => r.type), [
    "intent_received",
    "risk_approved",
    "order_reviewed",
    "order_placed",
    "fill_applied",
  ]);
});

test("rolloverSession clears daily counters and journals the boundary", async () => {
  const { runner, state, journal } = build();
  await runner.submit(intent());
  assert.equal(formatCents(state.dailyNotionalCents()), "100.00");
  assert.equal(state.dailyOrderCount(), 1);

  runner.rolloverSession();
  assert.equal(state.dailyNotionalCents(), 0n);
  assert.equal(state.dailyOrderCount(), 0);
  // Equity and position survive the boundary.
  assert.equal(formatCents(state.positionValueCents("AAPL")), "100.00");
  assert.equal(journal.read().at(-1)?.type, "session_reset");
});

test("runner refuses to trade when no trusted quote is available", async () => {
  const { runner, journal } = build({ quotesFor: {} }); // no AAPL quote
  const result = await runner.submit(intent());
  assert.equal(result.status, "no_data");
  // The intent is still recorded, but nothing was reviewed or placed.
  assert.deepEqual(journal.read().map((r) => r.type), ["intent_received"]);
});

test("runner uses the injected clock for the timestamp", async () => {
  const { runner, journal } = build();
  await runner.submit(intent());
  assert.equal(journal.read()[0]!.ts, NOW);
});

test("after reconciliation pauses, submissions are rejected as PAUSED", async () => {
  // State claims a holding the (empty) broker does not report -> pause.
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  const quotes = new StaticQuoteProvider({ AAPL: { last: "200.00" }, TSLA: { last: "250.00" } });
  const journal = new InMemoryJournal();
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.setPositionValue("TSLA", parseMoneyToCents("100.00")); // untracked by sim broker
  const runner = new AgentRunner({
    broker,
    quotes,
    journal,
    state,
    limits: limits(),
    accountNumber: "PAPER-1",
    clock: () => NOW,
  });

  const report = await runner.reconcile();
  assert.equal(report.paused, true);
  assert.equal(runner.runState, "PAUSED");

  const result = await runner.submit(intent());
  assert.equal(result.status, "rejected");
  if (result.status === "rejected") assert.equal(result.rejection.reasonCode, "PAUSED");
});

test("manual mode requires a confirm callback", () => {
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  const quotes = new StaticQuoteProvider({ AAPL: { last: "200.00" } });
  const journal = new InMemoryJournal();
  const state = new AgentState(parseMoneyToCents("10000.00"));
  assert.throws(
    () =>
      new AgentRunner({
        broker,
        quotes,
        journal,
        state,
        limits: limits("manual"),
        accountNumber: "PAPER-1",
      }),
  );
});

test("sweepStopLosses routes a protective sell through the risk-gated path", async () => {
  // Broker reports 1 share of AAPL; our tracked basis is $200; price is $150
  // => 25% loss, above the default 5% stop.
  const base = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  const broker = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "getEquityPositions") {
        return () => Promise.resolve({ data: { positions: [{ symbol: "AAPL", quantity: "1" }] }, isError: false });
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const quotes = new StaticQuoteProvider({ AAPL: { last: "150.00" } });
  const journal = new InMemoryJournal();
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.setPositionValue("AAPL", parseMoneyToCents("200.00"));
  const runner = new AgentRunner({
    broker,
    quotes,
    journal,
    state,
    limits: limits(),
    accountNumber: "PAPER-1",
    clock: () => NOW,
  });

  const outcomes = await runner.sweepStopLosses();
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0]!.signal.symbol, "AAPL");
  assert.equal(outcomes[0]!.result.status, "placed");
});

test("sweepStopLosses cuts risk while PAUSED when the flag permits it", async () => {
  const base = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  const broker = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "getEquityPositions") {
        return () => Promise.resolve({ data: { positions: [{ symbol: "AAPL", quantity: "1" }] }, isError: false });
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const quotes = new StaticQuoteProvider({ AAPL: { last: "150.00" } });
  const journal = new InMemoryJournal();
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.setPositionValue("AAPL", parseMoneyToCents("200.00"));
  state.setRunState("PAUSED"); // e.g. a drawdown pause is in effect
  const permissive = normalizeRiskConfig({
    ...DEFAULT_RAW_CONFIG,
    mode: "paper",
    risk: { ...DEFAULT_RAW_CONFIG.risk, allow_risk_reducing_when_paused: true },
  });
  const runner = new AgentRunner({
    broker,
    quotes,
    journal,
    state,
    limits: permissive,
    accountNumber: "PAPER-1",
    clock: () => NOW,
  });

  const outcomes = await runner.sweepStopLosses();
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0]!.result.status, "placed");
  assert.equal(runner.runState, "PAUSED"); // still paused; only the sell was allowed through
});

test("halt transitions to HALTED and subsequent submissions are rejected", async () => {
  const base = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  const broker = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "getEquityOrders") return () => Promise.resolve({ data: { orders: [] }, isError: false });
      return Reflect.get(target, prop, receiver);
    },
  });
  const quotes = new StaticQuoteProvider({ AAPL: { last: "200.00" } });
  const journal = new InMemoryJournal();
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const runner = new AgentRunner({
    broker,
    quotes,
    journal,
    state,
    limits: limits(),
    accountNumber: "PAPER-1",
    clock: () => NOW,
  });

  const report = await runner.halt();
  assert.equal(report.halted, true);
  assert.equal(runner.runState, "HALTED");

  const result = await runner.submit(intent());
  assert.equal(result.status, "rejected");
  if (result.status === "rejected") assert.equal(result.rejection.reasonCode, "HALTED");
});

