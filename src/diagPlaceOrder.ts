/**
 * RUNG 4 — one real, tiny order to validate the live place/fill SHAPE and our
 * parseFillFromOrder against reality. Places EXACTLY $1.00 of AAPL (market buy)
 * through the real broker, then polls get_equity_orders until the fill settles.
 *
 * This SPENDS REAL MONEY. Guarded: only runs when CONFIRM_REAL_ORDER=YES.
 * Run: $env:CONFIRM_REAL_ORDER="YES"; npx tsx src/diagPlaceOrder.ts
 */

import { connectRobinhood } from "./mcp/connection.js";
import { McpBrokerClient } from "./mcp/mcpBrokerClient.js";
import { parseAgenticAccount } from "./app/accounts.js";
import { parseEquityQuote } from "./ingestion/quoteProvider.js";
import { parseEquityPositions } from "./app/reconciliation.js";
import { parseFillFromOrder } from "./ingestion/fillEvent.js";
import { mintOrderApproval, type EquityOrder, type Side } from "./core/models.js";

const DOLLARS = "1.00";
const SYMBOL = "AAPL";
const POLL_ATTEMPTS = 6;
const POLL_SPACING_MS = 1500;

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function summarizeFill(label: string, data: unknown): void {
  const fill = parseFillFromOrder(data);
  if (!fill) {
    console.log(`${label}: parseFillFromOrder -> undefined (no execution reported yet)`);
    return;
  }
  console.log(
    `${label}: parseFillFromOrder -> qtyMicro=${fill.filledQtyMicro} priceCents=${fill.priceCents} notionalCents=${fill.notionalCents} state=${fill.state ?? "(none)"}`,
  );
}

async function main(): Promise<void> {
  if (process.env.CONFIRM_REAL_ORDER !== "YES") {
    console.error("Refusing to place a real order. Set CONFIRM_REAL_ORDER=YES to proceed.");
    process.exitCode = 1;
    return;
  }

  const side: Side = process.env.ORDER_SIDE === "sell" ? "sell" : "buy";

  const conn = await connectRobinhood({});
  try {
    const broker = new McpBrokerClient(conn.client);
    const now = Date.now();

    const accts = await broker.getAccounts();
    const account = parseAgenticAccount(accts.data);
    console.log("agentic account: …" + account.accountNumber.slice(-4));

    const quotes = await broker.getEquityQuotes([SYMBOL]);
    const snap = parseEquityQuote(quotes.data, SYMBOL, now, "diag");
    console.log(`live ${SYMBOL} last: ${snap?.last ?? "(unknown)"}`);

    const correlationId = `diag-${side}-${now}`;
    let order: EquityOrder;
    if (side === "buy") {
      order = {
        accountNumber: account.accountNumber,
        symbol: SYMBOL,
        side: "buy",
        type: "market",
        dollarAmount: DOLLARS,
        timeInForce: "gfd",
        marketHours: "regular_hours",
        correlationId,
      };
    } else {
      // Sell the EXACT held quantity so the position flattens cleanly.
      const positions = await broker.getEquityPositions(account.accountNumber);
      const pdataRaw = positions.data as Record<string, unknown>;
      const rawList =
        (Array.isArray(pdataRaw?.positions) && (pdataRaw.positions as unknown[])) ||
        (Array.isArray(pdataRaw?.results) && (pdataRaw.results as unknown[])) || [];
      if (rawList.length > 0) {
        console.log("position[0] keys:", Object.keys(rawList[0] as Record<string, unknown>));
        console.log("position[0]:", rawList[0]);
      }
      const held = parseEquityPositions(positions.data).find((p) => p.symbol === SYMBOL);
      if (!held) {
        console.error(`no ${SYMBOL} position to sell.`);
        process.exitCode = 1;
        return;
      }
      console.log(`selling exact held quantity: ${held.quantity} ${SYMBOL}`);
      order = {
        accountNumber: account.accountNumber,
        symbol: SYMBOL,
        side: "sell",
        type: "market",
        quantity: held.quantity,
        timeInForce: "gfd",
        marketHours: "regular_hours",
        correlationId,
      };
    }
    const approval = mintOrderApproval(correlationId, [`diag: manual one-off ${side} shape check`]);

    const desc = side === "buy" ? `$${DOLLARS} ${SYMBOL}` : `${order.quantity} ${SYMBOL}`;
    console.log(`\n>>> PLACING REAL MARKET ${side.toUpperCase()}: ${desc} (ref_id ${correlationId})`);
    const placed = await broker.placeEquityOrder(order, approval);
    console.log("place isError:", placed.isError);
    const pdata = placed.data as Record<string, unknown>;
    console.log("place response keys:", Object.keys(pdata ?? {}));
    console.log("place response:", JSON.stringify(pdata, null, 2).slice(0, 1200));
    summarizeFill("place", placed.data);

    // Identify the order id from the place response for targeted re-reads.
    const placedOrder =
      (pdata?.order as Record<string, unknown> | undefined) ?? pdata ?? {};
    const orderId =
      (placedOrder.id as string | undefined) ??
      (placedOrder.order_id as string | undefined) ??
      (pdata?.id as string | undefined);
    console.log("resolved order id:", orderId ?? "(none — will match by ref_id/symbol)");

    // Poll get_equity_orders until the fill settles (or attempts run out).
    for (let attempt = 1; attempt <= POLL_ATTEMPTS; attempt++) {
      await delay(POLL_SPACING_MS);
      const listed = await broker.getEquityOrders(
        orderId
          ? { accountNumber: account.accountNumber, orderId }
          : { accountNumber: account.accountNumber, symbol: SYMBOL },
      );
      const ldata = listed.data as Record<string, unknown>;
      const list =
        (Array.isArray(ldata?.orders) && (ldata.orders as unknown[])) ||
        (Array.isArray(ldata?.results) && (ldata.results as unknown[])) ||
        [];
      const mine = list
        .map((x) => x as Record<string, unknown>)
        .find((o) => o.ref_id === correlationId || o.id === orderId) ?? (list[0] as Record<string, unknown> | undefined);

      if (mine) {
        if (attempt === 1) console.log("\norder record keys:", Object.keys(mine));
        console.log(`poll #${attempt}: state=${String(mine.state ?? mine.status)}`);
        summarizeFill(`poll #${attempt}`, mine);
        const state = String(mine.state ?? mine.status ?? "").toLowerCase();
        if (["filled", "cancelled", "canceled", "rejected", "failed"].includes(state)) {
          console.log("\nfinal order record:", JSON.stringify(mine, null, 2).slice(0, 1500));
          return;
        }
      } else {
        console.log(`poll #${attempt}: order not found yet`);
      }
    }
    console.log("\n(polling ended without a terminal state — check the app/history)");
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error("place diag failed:", err);
  process.exitCode = 1;
});
