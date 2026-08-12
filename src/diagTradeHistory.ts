/**
 * Read-only probe: list accounts and pull real FILLED option orders so we can
 * measure actual trade history (win rate, R, holding time) instead of guessing.
 * Places NO orders. Run: npx tsx src/diagTradeHistory.ts
 */

import { connectRobinhood } from "./mcp/connection.js";

function unwrap(payload: unknown): unknown {
  const p = payload as Record<string, unknown> | null;
  if (p && typeof p === "object" && !Array.isArray(p) && "data" in p && "guide" in p) return p.data;
  return payload;
}

async function call(client: Awaited<ReturnType<typeof connectRobinhood>>["client"], name: string, args: Record<string, unknown>): Promise<{ data: unknown; isError: boolean }> {
  const res = (await client.callTool({ name, arguments: args })) as {
    structuredContent?: unknown;
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  let data: unknown = res.structuredContent;
  if (data === undefined) {
    const text = res.content?.find((c) => c.type === "text")?.text;
    data = text ? JSON.parse(text) : null;
  }
  return { data: unwrap(data), isError: res.isError === true };
}

function pickArray(obj: unknown, ...keys: string[]): Record<string, unknown>[] {
  const rec = obj as Record<string, unknown> | null;
  for (const k of keys) {
    const v = rec?.[k];
    if (Array.isArray(v)) return v as Record<string, unknown>[];
  }
  return [];
}

async function main(): Promise<void> {
  const conn = await connectRobinhood({});
  try {
    const client = conn.client;

    console.log("=== get_accounts ===");
    const acc = await call(client, "get_accounts", {});
    const accounts = pickArray(acc.data, "accounts", "results");
    for (const a of accounts) {
      console.log(
        `  account_number=${a.account_number} type=${a.type ?? a.brokerage_account_type} ` +
          `agentic_allowed=${a.agentic_allowed} option_level=${JSON.stringify(a.option_level)}`,
      );
    }

    // Probe get_option_orders for each account (first page, filled).
    for (const a of accounts) {
      const acctNum = String(a.account_number);
      console.log(`\n=== get_option_orders (account ${acctNum}, state=filled, page 1) ===`);
      const res = await call(client, "get_option_orders", { account_number: acctNum, state: "filled" });
      if (res.isError) {
        console.log("  isError; raw:", JSON.stringify(res.data).slice(0, 400));
        continue;
      }
      const rec = res.data as Record<string, unknown>;
      console.log("  top-level keys:", Object.keys(rec ?? {}));
      const orders = pickArray(res.data, "orders", "results");
      console.log(`  #orders (page 1)=${orders.length}`);
      const spy = orders.filter((o) => o.chain_symbol === "SPY" || o.symbol === "SPY");
      console.log(`  #SPY on page 1=${spy.length}`);
      if (orders[0]) {
        console.log("  first order keys:", Object.keys(orders[0]));
        console.log("  first order sample:", JSON.stringify(orders[0], null, 2).slice(0, 1400));
      }
      // Note whether there's a pagination cursor / next link.
      console.log("  next/cursor:", rec?.next ?? rec?.cursor ?? "(none)");
    }
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error("trade history probe failed:", err);
  process.exitCode = 1;
});
