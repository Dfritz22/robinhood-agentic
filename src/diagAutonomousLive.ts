/**
 * RUNG 6 — prove AUTONOMOUS mode: one real, tiny round-trip with NO human
 * confirm in the loop, through the same assembleLiveAgent -> AgentRunner ->
 * ExecutionService stack. This is the smallest possible test of the confirm-less
 * path and the broker-cap startup gate (docs/DESIGN.md §3.1).
 *
 * Autonomous mode refuses to start unless the broker's own agentic caps are
 * discoverable AND at least as tight as ours — OR the operator explicitly
 * accepts responsibility via allowUnverifiedBrokerCaps (meaning: you have set
 * caps in the Robinhood app at least as tight as config.autonomous.live.json).
 * We print the broker-cap report so we can SEE whether they were discoverable.
 *
 * This SPENDS REAL MONEY with no per-order human approval. Doubly guarded:
 * requires BOTH CONFIRM_REAL_ORDER=YES and CONFIRM_AUTONOMOUS=YES.
 * Run: $env:CONFIRM_REAL_ORDER="YES"; $env:CONFIRM_AUTONOMOUS="YES"; npx tsx src/diagAutonomousLive.ts
 */

import { assembleLiveAgent } from "./app/agentRunner.js";
import { parseEquityPositions } from "./app/reconciliation.js";
import { parseFillFromOrder } from "./ingestion/fillEvent.js";
import { formatCents } from "./core/money.js";
import { mintOrderApproval, type EquityOrder, type Intent } from "./core/models.js";

const SYMBOL = "AAPL";
const JOURNAL_PATH = "journal.rung6.jsonl";

function logResult(label: string, result: unknown): void {
  const r = result as Record<string, unknown>;
  if (r.status === "placed") {
    console.log(
      `${label}: PLACED filledNotional=${formatCents(r.filledNotionalCents as bigint)} realizedPnl=${formatCents(r.realizedPnlCents as bigint)}`,
    );
    const fill = parseFillFromOrder((r.placement as Record<string, unknown>)?.data);
    console.log(
      `${label}: place-response fill = ${fill ? `${fill.state ?? "(no state)"} qtyMicro=${fill.filledQtyMicro}` : "undefined (settled via re-read)"}`,
    );
  } else {
    console.log(`${label}: status=${String(r.status)}`, JSON.stringify(result).slice(0, 500));
  }
}

async function main(): Promise<void> {
  if (process.env.CONFIRM_REAL_ORDER !== "YES" || process.env.CONFIRM_AUTONOMOUS !== "YES") {
    console.error(
      "Refusing. Autonomous real trading needs BOTH CONFIRM_REAL_ORDER=YES and CONFIRM_AUTONOMOUS=YES.",
    );
    process.exitCode = 1;
    return;
  }

  // No confirm callback: autonomous mode never asks a human. allowUnverified is
  // required because Robinhood does not expose agentic caps over MCP — the
  // operator asserts app-side caps are set at least as tight as our config.
  const agent = await assembleLiveAgent({
    configPath: "config.autonomous.live.json",
    journalPath: JOURNAL_PATH,
    allowUnverifiedBrokerCaps: true,
  });

  try {
    const caps = agent.brokerCaps;
    console.log(
      `broker-cap report: discoverable=${caps.discoverable} ok=${caps.ok}` +
        (caps.brokerCaps.maxOrderNotionalCents !== undefined
          ? ` brokerMaxOrder=$${formatCents(caps.brokerCaps.maxOrderNotionalCents)}`
          : " brokerMaxOrder=(not exposed)") +
        (caps.brokerCaps.maxDailyNotionalCents !== undefined
          ? ` brokerMaxDaily=$${formatCents(caps.brokerCaps.maxDailyNotionalCents)}`
          : " brokerMaxDaily=(not exposed)"),
    );
    console.log(`account …${agent.accountNumber.slice(-4)} | reconciliation ok=${agent.reconciliation.ok} paused=${agent.reconciliation.paused}`);
    console.log(`starting internal ${SYMBOL} position: ${formatCents(agent.runner.state.positionValueCents(SYMBOL))}`);

    // --- BUY: sized to $1, placed autonomously (no confirm) + settled via re-read.
    const buyId = `rung6-buy-${Date.now()}`;
    const buy: Intent = { symbol: SYMBOL, side: "buy", correlationId: buyId, timestamp: Date.now() };
    console.log(`\n>>> AUTONOMOUS BUY intent ${buyId} (no human confirm)`);
    logResult("buy", await agent.runner.submit(buy));
    console.log(`internal ${SYMBOL} position after buy: ${formatCents(agent.runner.state.positionValueCents(SYMBOL))}`);

    // --- SELL: risk clamps to held value, placed autonomously + settled.
    const sellId = `rung6-sell-${Date.now()}`;
    const sell: Intent = { symbol: SYMBOL, side: "sell", correlationId: sellId, timestamp: Date.now() };
    console.log(`\n>>> AUTONOMOUS SELL intent ${sellId} (no human confirm)`);
    logResult("sell", await agent.runner.submit(sell));
    console.log(`internal ${SYMBOL} position after sell: ${formatCents(agent.runner.state.positionValueCents(SYMBOL))}`);

    // --- Flatten any residual dust with an exact-share sell for a clean finish.
    const positions = await agent.broker.getEquityPositions(agent.accountNumber);
    const held = parseEquityPositions(positions.data).find((p) => p.symbol === SYMBOL);
    if (held && Number(held.quantity) > 0) {
      console.log(`\nresidual ${held.quantity} ${SYMBOL} — flattening with an exact-share sell`);
      const flatId = `rung6-flat-${Date.now()}`;
      const order: EquityOrder = {
        accountNumber: agent.accountNumber,
        symbol: SYMBOL,
        side: "sell",
        type: "market",
        quantity: held.quantity,
        timeInForce: "gfd",
        marketHours: "regular_hours",
        correlationId: flatId,
      };
      const approval = mintOrderApproval(flatId, ["rung6: flatten residual dust"]);
      const placed = await agent.broker.placeEquityOrder(order, approval);
      console.log(`flatten place isError=${placed.isError}`);
    } else {
      console.log(`\nno residual ${SYMBOL} position — flat.`);
    }

    console.log(`\nfinal daily realizedPnl=${formatCents(agent.runner.state.dailyRealizedPnlCents())}`);
  } finally {
    await agent.close();
  }
}

main().catch((err) => {
  console.error("rung6 failed:", err);
  process.exitCode = 1;
});
