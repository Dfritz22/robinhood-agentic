/**
 * paperDemo — an offline, deterministic end-to-end demonstration of the
 * execution path (docs/DESIGN.md §5.3). It wires the SimulatedBrokerClient,
 * AgentState, and ExecutionService together and submits a few hand-authored
 * intents so the risk -> review -> place -> state loop can be observed without
 * any network or live account. There is NO strategy here: the intents are
 * fixtures, not signals.
 *
 * Run: npm run demo
 */

import { ExecutionService } from "./executionService.js";
import { resolveAgenticAccount } from "./accounts.js";
import { SimulatedBrokerClient } from "../mcp/simulatedBrokerClient.js";
import { AgentState } from "../state/agentState.js";
import { DEFAULT_RAW_CONFIG, normalizeRiskConfig } from "../config/riskConfig.js";
import { formatCents, parseMoneyToCents } from "../core/money.js";
import { InMemoryJournal } from "../journal/journal.js";
import { reconstructFromJournal } from "../journal/replay.js";
import type { Intent, MarketSnapshot } from "../core/models.js";

const NOW = Date.parse("2026-08-10T14:00:00Z"); // 10:00 America/New_York, inside window

function snapshot(symbol: string, last: string): MarketSnapshot {
  return { symbol, last, receivedAt: NOW - 100, source: "demo" };
}

function line(label: string, value: string): void {
  console.log(`  ${label.padEnd(20)} ${value}`);
}

async function main(): Promise<void> {
  const limits = normalizeRiskConfig(DEFAULT_RAW_CONFIG);
  const broker = new SimulatedBrokerClient({ accountNumber: "PAPER-DEMO" });
  const account = await resolveAgenticAccount(broker);
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const journal = new InMemoryJournal();
  const svc = new ExecutionService(broker, state, limits, account.accountNumber, { journal });

  console.log(`Paper demo — mode=${limits.mode}, account=${account.accountNumber}`);
  console.log(`Virtual equity: $${formatCents(state.virtualEquityCents())}\n`);

  // A mix that exercises approve, allow-list rejection, and a sell.
  const cases: Array<{ intent: Intent; snap: MarketSnapshot; note: string }> = [
    {
      intent: { symbol: "AAPL", side: "buy", correlationId: "demo-1", timestamp: NOW },
      snap: snapshot("AAPL", "200.00"),
      note: "buy AAPL (allowed)",
    },
    {
      intent: { symbol: "TSLA", side: "buy", correlationId: "demo-2", timestamp: NOW },
      snap: snapshot("TSLA", "250.00"),
      note: "buy TSLA (not on allow-list)",
    },
    {
      intent: { symbol: "AAPL", side: "sell", correlationId: "demo-3", timestamp: NOW },
      snap: snapshot("AAPL", "200.00"),
      note: "sell AAPL (reduces position)",
    },
  ];

  for (const { intent, snap, note } of cases) {
    console.log(`> ${note}`);
    const result = await svc.submit(intent, snap, NOW);
    line("status", result.status);
    if (result.status === "rejected") {
      line("reason", result.rejection.reasonCode);
      line("detail", result.rejection.detail ?? "");
    } else if (result.status === "placed") {
      line("filled notional", `$${formatCents(result.filledNotionalCents)}`);
    }
    line("daily notional", `$${formatCents(state.dailyNotionalCents())}`);
    line("AAPL position", `$${formatCents(state.positionValueCents("AAPL"))}`);
    console.log("");
  }

  // Prove the journal is a complete, replayable audit trail: rebuild a fresh
  // state purely from the log and confirm it matches the live state.
  console.log(`Journal: ${journal.read().length} records`);
  const rebuilt = reconstructFromJournal(journal, parseMoneyToCents("10000.00"));
  const matches =
    rebuilt.dailyNotionalCents() === state.dailyNotionalCents() &&
    rebuilt.positionValueCents("AAPL") === state.positionValueCents("AAPL");
  console.log(`Reconstructed from journal matches live state: ${matches}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
