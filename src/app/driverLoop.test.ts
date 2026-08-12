import { test } from "node:test";
import assert from "node:assert/strict";
import { DriverLoop, type IntentSource } from "./driverLoop.js";
import { AgentRunner } from "./agentRunner.js";
import { SimulatedBrokerClient } from "../mcp/simulatedBrokerClient.js";
import { StaticQuoteProvider } from "../ingestion/quoteProvider.js";
import { InMemoryJournal } from "../journal/journal.js";
import { AgentState } from "../state/agentState.js";
import { DEFAULT_RAW_CONFIG, normalizeRiskConfig } from "../config/riskConfig.js";
import { parseMoneyToCents, formatCents } from "../core/money.js";
import type { Intent } from "../core/models.js";

const NOW = Date.parse("2026-08-10T14:00:00Z"); // 10:00 ET, inside default window
const NEXT_DAY = NOW + 24 * 60 * 60 * 1000; // 10:00 ET the following calendar day

function intent(overrides: Partial<Intent> = {}): Intent {
  return { symbol: "AAPL", side: "buy", correlationId: "cid-1", timestamp: NOW, ...overrides };
}

function build() {
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  const quotes = new StaticQuoteProvider({ AAPL: { last: "200.00" } });
  const journal = new InMemoryJournal();
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const runner = new AgentRunner({
    broker,
    quotes,
    journal,
    state,
    limits: normalizeRiskConfig({ ...DEFAULT_RAW_CONFIG, mode: "paper" }),
    accountNumber: "PAPER-1",
    clock: () => NOW,
  });
  return { broker, quotes, journal, state, runner };
}

/** A DriverLoop wired to a fixed clock, no-op sleep, and the given strategy. */
function loopOver(runner: AgentRunner, strategy: IntentSource, clock: () => number = () => NOW): DriverLoop {
  return new DriverLoop({
    runner,
    strategy,
    tickIntervalMs: 1000,
    clock,
    sleep: async () => {},
  });
}

test("a tick runs the safety pipeline and routes strategy intents through the runner", async () => {
  const { runner, state } = build();
  const loop = loopOver(runner, () => [intent()]);

  const report = await loop.runOnce(NOW);

  assert.equal(report.runState, "RUNNING");
  assert.equal(report.reconciled, true);
  assert.equal(report.paused, false);
  assert.equal(report.submitted.length, 1);
  assert.equal(report.submitted[0]!.result.status, "placed");
  assert.equal(formatCents(state.positionValueCents("AAPL")), "100.00");
});

test("HALTED skips the entire tick and never calls the strategy", async () => {
  const { runner } = build();
  let strategyCalls = 0;
  const loop = loopOver(runner, () => {
    strategyCalls++;
    return [intent()];
  });

  await runner.halt(NOW); // absolute stop
  const report = await loop.runOnce(NOW);

  assert.equal(report.skipped, "halted");
  assert.equal(report.runState, "HALTED");
  assert.equal(report.submitted.length, 0);
  assert.equal(strategyCalls, 0);
});

test("an empty strategy proposes nothing but still runs the safety pipeline", async () => {
  const { runner } = build();
  const loop = loopOver(runner, () => []);

  const report = await loop.runOnce(NOW);

  assert.equal(report.reconciled, true);
  assert.equal(report.submitted.length, 0);
  assert.equal(report.stopLosses.length, 0);
});

test("a session boundary rolls daily counters over before the tick trades", async () => {
  const { runner, state } = build();
  const loop = loopOver(runner, () => []); // no trades; isolate the rollover
  state.addDailyNotional(parseMoneyToCents("100.00")); // pretend earlier activity

  const first = await loop.runOnce(NOW); // establishes the session key
  assert.equal(first.sessionRolled, false);
  assert.equal(formatCents(state.dailyNotionalCents()), "100.00");

  const next = await loop.runOnce(NEXT_DAY); // new calendar day
  assert.equal(next.sessionRolled, true);
  assert.equal(state.dailyNotionalCents(), 0n);
});

test("start() ticks until stop() is requested", async () => {
  const { runner } = build();
  let calls = 0;
  let loop: DriverLoop;
  const strategy: IntentSource = () => {
    calls++;
    if (calls >= 2) loop.stop();
    return [];
  };
  loop = loopOver(runner, strategy);

  await loop.start();

  assert.equal(calls, 2);
  assert.equal(loop.isRunning, false);
});
