import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseEquityPositions,
  reconcilePositions,
  type BrokerPosition,
} from "./reconciliation.js";
import { AgentState } from "../state/agentState.js";
import { InMemoryJournal } from "../journal/journal.js";
import { StaticQuoteProvider } from "../ingestion/quoteProvider.js";
import { parseMoneyToCents } from "../core/money.js";
import type { BrokerClient, BrokerResult } from "../mcp/brokerClient.js";

const NOW = 1_770_000_000_000;

/** A broker stub that returns fixed equity positions. */
function brokerWithPositions(positions: unknown, isError = false): BrokerClient {
  const result: BrokerResult = { data: positions, isError };
  return new Proxy({} as BrokerClient, {
    get(_t, prop) {
      if (prop === "getEquityPositions") return () => Promise.resolve(result);
      return () => Promise.reject(new Error(`unexpected call: ${String(prop)}`));
    },
  });
}

function stateHolding(symbols: string[]): AgentState {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  for (const s of symbols) state.setPositionValue(s, parseMoneyToCents("100.00"));
  return state;
}

test("parseEquityPositions reads nonzero holdings, skips zero/malformed", () => {
  const parsed = parseEquityPositions({
    positions: [
      { symbol: "AAPL", quantity: "1.5" },
      { symbol: "MSFT", shares: 0 },
      { ticker: "NVDA", position: "2" },
      { quantity: "3" },
    ],
  });
  assert.deepEqual(
    parsed.sort((a, b) => a.symbol.localeCompare(b.symbol)),
    [
      { symbol: "AAPL", quantity: "1.5" },
      { symbol: "NVDA", quantity: "2" },
    ] as BrokerPosition[],
  );
});

test("reconcile: agreement stays RUNNING and values positions", async () => {
  const state = stateHolding(["AAPL"]);
  const broker = brokerWithPositions({ positions: [{ symbol: "AAPL", quantity: "2" }] });
  const quotes = new StaticQuoteProvider({ AAPL: { last: "200.00" } });

  const report = await reconcilePositions({ state, broker, quotes, accountNumber: "A1", now: NOW });
  assert.equal(report.ok, true);
  assert.equal(report.paused, false);
  assert.equal(state.runState, "RUNNING");
  assert.equal(report.marketValue.AAPL, "400.00"); // 2 shares * $200
});

test("reconcile: symbol missing at broker pauses the agent", async () => {
  const state = stateHolding(["AAPL"]);
  const broker = brokerWithPositions({ positions: [] });
  const quotes = new StaticQuoteProvider({ AAPL: { last: "200.00" } });
  const journal = new InMemoryJournal();

  const report = await reconcilePositions({ state, broker, quotes, accountNumber: "A1", now: NOW, journal });
  assert.equal(report.ok, false);
  assert.deepEqual(report.missingAtBroker, ["AAPL"]);
  assert.equal(report.paused, true);
  assert.equal(state.runState, "PAUSED");
  assert.deepEqual(journal.read().map((r) => r.type), ["run_state_changed"]);
});

test("reconcile: untracked broker holding pauses the agent", async () => {
  const state = stateHolding([]);
  const broker = brokerWithPositions({ positions: [{ symbol: "TSLA", quantity: "5" }] });
  const quotes = new StaticQuoteProvider({ TSLA: { last: "250.00" } });

  const report = await reconcilePositions({ state, broker, quotes, accountNumber: "A1", now: NOW });
  assert.equal(report.ok, false);
  assert.deepEqual(report.untrackedFromBroker, ["TSLA"]);
  assert.equal(state.runState, "PAUSED");
});

test("reconcile: an unvaluable broker holding (no trusted quote) pauses", async () => {
  const state = stateHolding(["AAPL"]);
  const broker = brokerWithPositions({ positions: [{ symbol: "AAPL", quantity: "1" }] });
  const quotes = new StaticQuoteProvider({}); // no quote available

  const report = await reconcilePositions({ state, broker, quotes, accountNumber: "A1", now: NOW });
  assert.equal(report.ok, false);
  assert.deepEqual(report.unvaluable, ["AAPL"]);
  assert.equal(state.runState, "PAUSED");
});

test("reconcile: broker read error pauses (fail-closed)", async () => {
  const state = stateHolding(["AAPL"]);
  const broker = brokerWithPositions({}, true);
  const quotes = new StaticQuoteProvider({ AAPL: { last: "200.00" } });

  const report = await reconcilePositions({ state, broker, quotes, accountNumber: "A1", now: NOW });
  assert.equal(report.ok, false);
  assert.equal(state.runState, "PAUSED");
});

test("reconcile: does not override an already HALTED state", async () => {
  const state = stateHolding(["AAPL"]);
  state.setRunState("HALTED");
  const broker = brokerWithPositions({ positions: [] });
  const quotes = new StaticQuoteProvider({ AAPL: { last: "200.00" } });
  const journal = new InMemoryJournal();

  const report = await reconcilePositions({ state, broker, quotes, accountNumber: "A1", now: NOW, journal });
  assert.equal(report.paused, true);
  assert.equal(state.runState, "HALTED"); // not downgraded to PAUSED
  assert.equal(journal.read().length, 0); // no transition recorded
});
