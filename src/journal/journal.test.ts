import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemoryJournal,
  JsonlJournal,
  encodeRecord,
  decodeRecord,
  type JournalRecord,
} from "./journal.js";
import { reconstructState, reconstructFromJournal } from "./replay.js";
import { ExecutionService } from "../app/executionService.js";
import { SimulatedBrokerClient } from "../mcp/simulatedBrokerClient.js";
import { AgentState } from "../state/agentState.js";
import { DEFAULT_RAW_CONFIG, normalizeRiskConfig } from "../config/riskConfig.js";
import { parseMoneyToCents, formatCents } from "../core/money.js";
import type { Intent, MarketSnapshot } from "../core/models.js";

const NOW = Date.parse("2026-08-10T14:00:00Z"); // 10:00 ET, inside default window

function snapshot(symbol = "AAPL"): MarketSnapshot {
  return { symbol, last: "200.00", receivedAt: NOW - 100, source: "test" };
}

function intent(overrides: Partial<Intent> = {}): Intent {
  return { symbol: "AAPL", side: "buy", correlationId: "cid-1", timestamp: NOW, ...overrides };
}

test("bigint codec round-trips exactly", () => {
  const record: JournalRecord<"fill_applied"> = {
    seq: 0,
    ts: NOW,
    type: "fill_applied",
    correlationId: "cid-1",
    data: {
      symbol: "AAPL",
      side: "buy",
      filledNotionalCents: 10000n,
      filledQtyMicro: 500000n,
      priceCents: 20000n,
      fillSource: "assumed",
      realizedPnlCents: 0n,
      positionQtyMicro: 500000n,
      positionCostCents: 10000n,
      virtualEquityCents: 1000000n,
      dailyNotionalCents: 10000n,
    },
  };
  const decoded = decodeRecord(encodeRecord(record)) as JournalRecord<"fill_applied">;
  assert.equal(decoded.data.filledNotionalCents, 10000n);
  assert.equal(typeof decoded.data.filledNotionalCents, "bigint");
  assert.equal(decoded.seq, 0);
});

test("InMemoryJournal assigns monotonic sequence numbers", () => {
  const j = new InMemoryJournal();
  j.append({ type: "intent_received", ts: NOW, data: { symbol: "AAPL", side: "buy" } });
  j.append({ type: "run_state_changed", ts: NOW, data: { from: "RUNNING", to: "PAUSED" } });
  const records = j.read();
  assert.deepEqual(records.map((r) => r.seq), [0, 1]);
});

test("JsonlJournal persists and continues seq across reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "rh-journal-"));
  const path = join(dir, "journal.jsonl");
  try {
    const a = new JsonlJournal(path);
    a.append({ type: "intent_received", ts: NOW, data: { symbol: "AAPL", side: "buy" } });
    a.append({ type: "intent_received", ts: NOW, data: { symbol: "MSFT", side: "buy" } });

    // Reopen: a fresh instance must continue numbering, not restart at 0.
    const b = new JsonlJournal(path);
    const rec = b.append({ type: "run_state_changed", ts: NOW, data: { from: "RUNNING", to: "HALTED" } });
    assert.equal(rec.seq, 2);
    assert.equal(b.read().length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ExecutionService writes a full audit trail for a placement", async () => {
  const journal = new InMemoryJournal();
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const limits = normalizeRiskConfig(DEFAULT_RAW_CONFIG);
  const svc = new ExecutionService(broker, state, limits, "PAPER-1", { journal });

  const result = await svc.submit(intent(), snapshot(), NOW);
  assert.equal(result.status, "placed");

  const types = journal.read().map((r) => r.type);
  assert.deepEqual(types, [
    "intent_received",
    "risk_approved",
    "order_reviewed",
    "order_placed",
    "fill_applied",
  ]);
});

test("a rejected intent journals intent + rejection only", async () => {
  const journal = new InMemoryJournal();
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const limits = normalizeRiskConfig(DEFAULT_RAW_CONFIG);
  const svc = new ExecutionService(broker, state, limits, "PAPER-1", { journal });

  await svc.submit(intent({ symbol: "TSLA" }), snapshot("TSLA"), NOW);
  const types = journal.read().map((r) => r.type);
  assert.deepEqual(types, ["intent_received", "risk_rejected"]);
});

test("reconstructState rebuilds daily notional and positions from the journal", async () => {
  const journal = new InMemoryJournal();
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-1" });
  const live = new AgentState(parseMoneyToCents("10000.00"));
  const limits = normalizeRiskConfig(DEFAULT_RAW_CONFIG);
  const svc = new ExecutionService(broker, live, limits, "PAPER-1", { journal });

  await svc.submit(intent({ correlationId: "c1" }), snapshot(), NOW);
  await svc.submit(intent({ correlationId: "c2" }), snapshot(), NOW);
  await svc.submit(intent({ correlationId: "c3", side: "sell" }), snapshot(), NOW);

  // Rebuild a fresh state purely from the log; it must match the live state.
  const rebuilt = reconstructFromJournal(journal, parseMoneyToCents("10000.00"));
  assert.equal(
    formatCents(rebuilt.positionValueCents("AAPL")),
    formatCents(live.positionValueCents("AAPL")),
  );
  assert.equal(
    formatCents(rebuilt.dailyNotionalCents()),
    formatCents(live.dailyNotionalCents()),
  );
  assert.equal(
    formatCents(rebuilt.virtualEquityCents()),
    formatCents(live.virtualEquityCents()),
  );
});

test("reconstructState rebuilds realized equity and clears at a session reset", () => {
  const records: JournalRecord[] = [
    {
      seq: 0,
      ts: NOW,
      type: "fill_applied",
      correlationId: "b1",
      data: {
        symbol: "AAPL",
        side: "buy",
        filledNotionalCents: 20000n,
        filledQtyMicro: 1_000_000n,
        priceCents: 20000n,
        fillSource: "assumed",
        realizedPnlCents: 0n,
        positionQtyMicro: 1_000_000n,
        positionCostCents: 20000n,
        virtualEquityCents: 1_000_000n,
        dailyNotionalCents: 20000n,
      },
    },
    {
      seq: 1,
      ts: NOW,
      type: "fill_applied",
      correlationId: "s1",
      data: {
        symbol: "AAPL",
        side: "sell",
        filledNotionalCents: 25000n,
        filledQtyMicro: 1_000_000n,
        priceCents: 25000n,
        fillSource: "assumed",
        realizedPnlCents: 5000n,
        positionQtyMicro: 0n,
        positionCostCents: 0n,
        virtualEquityCents: 1_005_000n,
        dailyNotionalCents: 45000n,
      },
    },
    {
      seq: 2,
      ts: NOW,
      type: "session_reset",
      data: { clearedNotionalCents: 45000n, clearedRealizedPnlCents: 5000n, clearedOrderCount: 2 },
    },
  ];

  const state = reconstructState(records, parseMoneyToCents("10000.00"));
  assert.equal(formatCents(state.virtualEquityCents()), "10050.00"); // realized gain survives
  assert.equal(state.consecutiveLosses(), 0);
  assert.equal(state.dailyNotionalCents(), 0n); // cleared by the session reset
  assert.equal(state.dailyRealizedPnlCents(), 0n);
  assert.deepEqual(state.heldSymbols(), []);
});


test("reconstructState replays run-state transitions", () => {
  const records: JournalRecord[] = [
    { seq: 0, ts: NOW, type: "run_state_changed", data: { from: "RUNNING", to: "PAUSED" } },
    { seq: 1, ts: NOW, type: "run_state_changed", data: { from: "PAUSED", to: "HALTED" } },
  ];
  const state = reconstructState(records, parseMoneyToCents("10000.00"));
  assert.equal(state.runState, "HALTED");
});
