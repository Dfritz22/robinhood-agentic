/**
 * RUNG 5 — one real, tiny round-trip driven through the ACTUAL live runner
 * (assembleLiveAgent -> AgentRunner -> ExecutionService), to watch the async
 * settlement re-read book the REAL fill instead of the assumed snapshot price.
 *
 * Uses config.manual.live.json (manual mode, $1 caps). Manual mode auto-confirms
 * here after logging the broker review. A buy Intent is sized by the risk module
 * to $1 of AAPL; the runner places it, then re-reads get_equity_orders until the
 * fill settles and books the real execution. A sell Intent then flattens it, and
 * any residual dust is closed with an exact-share market sell for a clean finish.
 *
 * This SPENDS REAL MONEY. Guarded: only runs when CONFIRM_REAL_ORDER=YES.
 * Run: $env:CONFIRM_REAL_ORDER="YES"; npx tsx src/diagRunnerLive.ts
 */

import { assembleLiveAgent } from "./app/agentRunner.js";
import type { ConfirmFn } from "./app/executionService.js";
import { parseEquityPositions } from "./app/reconciliation.js";
import { parseFillFromOrder } from "./ingestion/fillEvent.js";
import { formatCents } from "./core/money.js";
import { mintOrderApproval, type EquityOrder, type Intent } from "./core/models.js";

const SYMBOL = "AAPL";
const JOURNAL_PATH = "journal.rung5.jsonl";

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
  if (process.env.CONFIRM_REAL_ORDER !== "YES") {
    console.error("Refusing to place a real order. Set CONFIRM_REAL_ORDER=YES to proceed.");
    process.exitCode = 1;
    return;
  }

  const confirm: ConfirmFn = async ({ order, review }) => {
    console.log(
      `  confirm? ${order.side} ${order.dollarAmount ? "$" + order.dollarAmount : order.quantity} ${order.symbol}` +
        ` — review keys: ${Object.keys((review as { data?: Record<string, unknown> }).data ?? {}).join(", ")}`,
    );
    return true; // auto-approve for this validation run
  };

  const agent = await assembleLiveAgent({
    configPath: "config.manual.live.json",
    journalPath: JOURNAL_PATH,
    confirm,
  });

  try {
    console.log(`account …${agent.accountNumber.slice(-4)} | reconciliation ok=${agent.reconciliation.ok} paused=${agent.reconciliation.paused}`);
    console.log(`starting internal ${SYMBOL} position: ${formatCents(agent.runner.state.positionValueCents(SYMBOL))}`);

    // --- BUY: sized to $1 by the risk module, placed + settled through the runner.
    const buyId = `rung5-buy-${Date.now()}`;
    const buy: Intent = { symbol: SYMBOL, side: "buy", correlationId: buyId, timestamp: Date.now() };
    console.log(`\n>>> BUY intent ${buyId}`);
    logResult("buy", await agent.runner.submit(buy));
    console.log(`internal ${SYMBOL} position after buy: ${formatCents(agent.runner.state.positionValueCents(SYMBOL))}`);

    // --- SELL: risk module clamps to the held value; placed + settled through the runner.
    const sellId = `rung5-sell-${Date.now()}`;
    const sell: Intent = { symbol: SYMBOL, side: "sell", correlationId: sellId, timestamp: Date.now() };
    console.log(`\n>>> SELL intent ${sellId}`);
    logResult("sell", await agent.runner.submit(sell));
    console.log(`internal ${SYMBOL} position after sell: ${formatCents(agent.runner.state.positionValueCents(SYMBOL))}`);

    // --- Flatten any residual dust with an exact-share market sell for a clean finish.
    const positions = await agent.broker.getEquityPositions(agent.accountNumber);
    const held = parseEquityPositions(positions.data).find((p) => p.symbol === SYMBOL);
    if (held && Number(held.quantity) > 0) {
      console.log(`\nresidual ${held.quantity} ${SYMBOL} — flattening with an exact-share sell`);
      const flatId = `rung5-flat-${Date.now()}`;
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
      const approval = mintOrderApproval(flatId, ["rung5: flatten residual dust"]);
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
  console.error("rung5 failed:", err);
  process.exitCode = 1;
});
