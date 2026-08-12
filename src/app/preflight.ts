/**
 * Preflight — a SAFE live-wiring check (docs/DESIGN.md §4). It authenticates to
 * Robinhood, resolves the agentic account, reconstructs state from the journal,
 * and runs startup reconciliation, then prints a status summary and exits. It
 * submits NO intents and places NO orders — it only proves the full live stack
 * assembles and that our books agree with the broker.
 *
 * Run: npm run preflight
 */

import { assembleLiveAgent } from "./agentRunner.js";
import { formatCents } from "../core/money.js";

async function main(): Promise<void> {
  const configPath = process.env.RISK_CONFIG_PATH;
  const journalPath = process.env.JOURNAL_PATH;

  const agent = await assembleLiveAgent({
    ...(configPath ? { configPath } : {}),
    ...(journalPath ? { journalPath } : {}),
    // Preflight never places orders; a rejecting confirm satisfies the
    // manual-mode guard without ever being invoked.
    confirm: async () => false,
  });

  try {
    const { limits, accountNumber, reconciliation, runner } = agent;
    console.log("Preflight — live wiring OK");
    console.log(`  mode              ${limits.mode}`);
    console.log(`  account           ${accountNumber}`);
    console.log(`  run state         ${runner.runState}`);
    console.log(`  virtual equity    $${formatCents(runner.state.virtualEquityCents())}`);
    console.log(`  daily notional    $${formatCents(runner.state.dailyNotionalCents())}`);
    console.log(`  tracked symbols   ${runner.state.heldSymbols().join(", ") || "(none)"}`);
    console.log("");
    console.log("Broker caps (§3.1):");
    console.log(`  discoverable      ${agent.brokerCaps.discoverable}`);
    console.log(
      `  broker max order  ${agent.brokerCaps.brokerCaps.maxOrderNotionalCents !== undefined ? "$" + formatCents(agent.brokerCaps.brokerCaps.maxOrderNotionalCents) : "(unknown)"}`,
    );
    console.log(
      `  broker max daily  ${agent.brokerCaps.brokerCaps.maxDailyNotionalCents !== undefined ? "$" + formatCents(agent.brokerCaps.brokerCaps.maxDailyNotionalCents) : "(unknown)"}`,
    );
    console.log(`  agent within caps ${agent.brokerCaps.ok}`);
    console.log("");
    console.log("Reconciliation:");
    console.log(`  ok                ${reconciliation.ok}`);
    console.log(`  paused            ${reconciliation.paused}`);
    console.log(`  broker positions  ${reconciliation.brokerPositions.length}`);
    if (reconciliation.missingAtBroker.length) {
      console.log(`  missing at broker ${reconciliation.missingAtBroker.join(", ")}`);
    }
    if (reconciliation.untrackedFromBroker.length) {
      console.log(`  untracked         ${reconciliation.untrackedFromBroker.join(", ")}`);
    }
    if (reconciliation.unvaluable.length) {
      console.log(`  unvaluable        ${reconciliation.unvaluable.join(", ")}`);
    }
    if (!reconciliation.ok) {
      console.log("\nAgent is PAUSED pending manual review — no orders will be placed.");
    }
  } finally {
    await agent.close();
  }
}

main().catch((err) => {
  console.error("Preflight failed:", err);
  process.exitCode = 1;
});
