/**
 * One-off live diagnostic (READ-ONLY): fetch a real AAPL quote and the real
 * account balance, then confirm our own parser reads the quote the same way.
 * No orders are placed. Run: npx tsx src/diagLive.ts
 */

import { connectRobinhood } from "./mcp/connection.js";
import { McpBrokerClient } from "./mcp/mcpBrokerClient.js";
import { parseAgenticAccount } from "./app/accounts.js";
import { parseEquityQuote } from "./ingestion/quoteProvider.js";
import { parseWorkingOrders } from "./app/controls.js";
import { parseFillFromOrder } from "./ingestion/fillEvent.js";
import type { EquityOrder } from "./core/models.js";

const MONEY_KEY = /(cash|buying_power|equity|market_value|balance|funds|value|amount|total|withdraw)/i;

function redactAccount(v: string): string {
  return v.length > 4 ? `…${v.slice(-4)}` : v;
}

/** Pull the account array out of the get_accounts payload (post-unwrap). */
function accountList(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) return data as Record<string, unknown>[];
  const rec = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  const candidate = rec.accounts ?? rec.results ?? rec.data;
  return Array.isArray(candidate) ? (candidate as Record<string, unknown>[]) : [];
}

function printMoneyFields(label: string, rec: Record<string, unknown>): void {
  console.log(`\n${label} keys:`, Object.keys(rec));
  for (const [k, v] of Object.entries(rec)) {
    if (MONEY_KEY.test(k) && (typeof v === "string" || typeof v === "number")) {
      console.log(`  ${k} = ${v}`);
    }
  }
}

async function main(): Promise<void> {
  const conn = await connectRobinhood({});
  try {
    const broker = new McpBrokerClient(conn.client);

    // ---- Resolve the funded agentic account ----
    const accts = await broker.getAccounts();
    const account = parseAgenticAccount(accts.data);
    console.log("agentic account:", redactAccount(account.accountNumber));
    const acctList = accountList(accts.data);
    const acctRec = acctList.find(
      (a) => (a.account_number ?? a.accountNumber) === account.accountNumber,
    );
    if (acctRec) printMoneyFields("account record", acctRec);

    // ---- Account balance via get_portfolio ----
    const portfolio = await broker.getPortfolio(account.accountNumber);
    console.log("\nget_portfolio isError:", portfolio.isError);
    const pdata = portfolio.data as Record<string, unknown>;
    const pInner = (Array.isArray(pdata) ? pdata[0] : (pdata?.portfolio ?? pdata?.results ?? pdata)) as Record<string, unknown>;
    printMoneyFields("portfolio", pInner ?? {});

    // ---- Live AAPL quote (raw shape) ----
    const now = Date.now();
    const quotes = await broker.getEquityQuotes(["AAPL"]);
    console.log("\nget_equity_quotes isError:", quotes.isError);
    const qdata = quotes.data as Record<string, unknown>;
    console.log("quote top-level keys:", Object.keys(qdata ?? {}));
    const qList = (Array.isArray(qdata?.quotes) && (qdata.quotes as unknown[])) ||
      (Array.isArray(qdata?.results) && (qdata.results as unknown[])) ||
      (Array.isArray(qdata) && qdata) || [];
    if (qList.length > 0) {
      console.log("quote[0] keys:", Object.keys(qList[0] as Record<string, unknown>));
      console.log("quote[0]:", qList[0]);
    } else {
      console.log("raw quote payload:", JSON.stringify(qdata).slice(0, 500));
    }

    // ---- Confirm OUR parser reads the same quote ----
    const snap = parseEquityQuote(quotes.data, "AAPL", now, "diag");
    console.log("\nparseEquityQuote ->", snap ?? "undefined (parser could NOT read it)");

    // ---- get_equity_orders shape (read-only) ----
    const orders = await broker.getEquityOrders({ accountNumber: account.accountNumber });
    console.log("\nget_equity_orders isError:", orders.isError);
    const odata = orders.data as Record<string, unknown>;
    console.log("orders top-level keys:", Object.keys(odata ?? {}));
    const oList = (Array.isArray(odata?.results) && (odata.results as unknown[])) ||
      (Array.isArray(odata?.orders) && (odata.orders as unknown[])) ||
      (Array.isArray(odata) && odata) || [];
    console.log("order count:", oList.length);
    if (oList.length > 0) {
      console.log("order[0] keys:", Object.keys(oList[0] as Record<string, unknown>));
      console.log("order[0]:", oList[0]);
    }
    console.log("parseWorkingOrders ->", parseWorkingOrders(orders.data).length, "working order(s)");

    // ---- Pre-trade review of a $1 AAPL market buy (READ-ONLY: creates NO order) ----
    const reviewOrder: EquityOrder = {
      accountNumber: account.accountNumber,
      symbol: "AAPL",
      side: "buy",
      type: "market",
      dollarAmount: "1.00",
      correlationId: `diag-review-${now}`,
    };
    const review = await broker.reviewEquityOrder(reviewOrder);
    console.log("\nreview_equity_order isError:", review.isError);
    const rdata = review.data as Record<string, unknown>;
    console.log("review keys:", Object.keys(rdata ?? {}));
    console.log("review payload:", JSON.stringify(rdata).slice(0, 600));
    console.log("parseFillFromOrder(review) ->", parseFillFromOrder(review.data) ?? "undefined (no fill in a review, as expected)");
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error("diag failed:", err);
  process.exitCode = 1;
});
