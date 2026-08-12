import { test } from "node:test";
import assert from "node:assert/strict";
import { detectStopLosses } from "./stopLoss.js";
import { AgentState } from "../state/agentState.js";
import { StaticQuoteProvider } from "../ingestion/quoteProvider.js";
import { parseMoneyToCents } from "../core/money.js";
import type { BrokerPosition } from "../app/reconciliation.js";

const NOW = 1_770_000_000_000;
const STOP_5PCT = 500n; // 5% in basis points

function stateWithBasis(symbol: string, basis: string): AgentState {
  const state = new AgentState(parseMoneyToCents("10000.00"));
  state.setPositionValue(symbol, parseMoneyToCents(basis));
  return state;
}

const positions = (p: Array<[string, string]>): BrokerPosition[] =>
  p.map(([symbol, quantity]) => ({ symbol, quantity }));

test("emits a protective sell when unrealized loss breaches the stop", async () => {
  // Cost basis $200 for 1 share; price falls to $180 => 10% loss > 5%.
  const state = stateWithBasis("AAPL", "200.00");
  const quotes = new StaticQuoteProvider({ AAPL: { last: "180.00" } });
  const signals = await detectStopLosses({
    state,
    brokerPositions: positions([["AAPL", "1"]]),
    quotes,
    stopLossPctBps: STOP_5PCT,
    now: NOW,
  });
  assert.equal(signals.length, 1);
  const s = signals[0]!;
  assert.equal(s.symbol, "AAPL");
  assert.equal(s.lossBps, 1000n); // 10%
  assert.equal(s.intent.side, "sell");
  assert.equal(s.intent.correlationId, `stoploss-AAPL-${NOW}`);
});

test("no signal when the loss is within the stop threshold", async () => {
  const state = stateWithBasis("AAPL", "200.00");
  const quotes = new StaticQuoteProvider({ AAPL: { last: "196.00" } }); // 2% < 5%
  const signals = await detectStopLosses({
    state,
    brokerPositions: positions([["AAPL", "1"]]),
    quotes,
    stopLossPctBps: STOP_5PCT,
    now: NOW,
  });
  assert.equal(signals.length, 0);
});

test("no signal on a gain", async () => {
  const state = stateWithBasis("AAPL", "200.00");
  const quotes = new StaticQuoteProvider({ AAPL: { last: "220.00" } });
  const signals = await detectStopLosses({
    state,
    brokerPositions: positions([["AAPL", "1"]]),
    quotes,
    stopLossPctBps: STOP_5PCT,
    now: NOW,
  });
  assert.equal(signals.length, 0);
});

test("disabled when stopLossPctBps is 0", async () => {
  const state = stateWithBasis("AAPL", "200.00");
  const quotes = new StaticQuoteProvider({ AAPL: { last: "100.00" } });
  const signals = await detectStopLosses({
    state,
    brokerPositions: positions([["AAPL", "1"]]),
    quotes,
    stopLossPctBps: 0n,
    now: NOW,
  });
  assert.equal(signals.length, 0);
});

test("skips symbols with no tracked basis or no trusted quote", async () => {
  const state = stateWithBasis("AAPL", "200.00"); // MSFT has no basis
  const quotes = new StaticQuoteProvider({}); // no quotes at all
  const signals = await detectStopLosses({
    state,
    brokerPositions: positions([["AAPL", "1"], ["MSFT", "1"]]),
    quotes,
    stopLossPctBps: STOP_5PCT,
    now: NOW,
  });
  assert.equal(signals.length, 0); // AAPL unvaluable, MSFT no basis
});

test("handles fractional shares in the valuation", async () => {
  // 2.5 shares, basis $500, price $150 => value $375 => 25% loss.
  const state = stateWithBasis("AAPL", "500.00");
  const quotes = new StaticQuoteProvider({ AAPL: { last: "150.00" } });
  const signals = await detectStopLosses({
    state,
    brokerPositions: positions([["AAPL", "2.5"]]),
    quotes,
    stopLossPctBps: STOP_5PCT,
    now: NOW,
  });
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.marketValueCents, parseMoneyToCents("375.00"));
  assert.equal(signals[0]!.lossBps, 2500n);
});
