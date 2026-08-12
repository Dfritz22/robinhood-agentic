/**
 * One-off READ-ONLY diagnostic: dump the raw get_option_quotes shape for a
 * still-active near-ATM SPY contract so we can confirm the tape recorder's
 * option-quote parser matches the real field names. No orders.
 *
 *   EXP=2026-08-11 npx tsx src/live/diagOptionQuote.ts
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { connectRobinhood } from "../mcp/connection.js";
import { parseEquityQuote } from "../ingestion/quoteProvider.js";
import { resolveContract } from "../backtest/optionData.js";

function unwrap(p: unknown): unknown {
  const r = p as Record<string, unknown> | null;
  return r && typeof r === "object" && !Array.isArray(r) && "data" in r && "guide" in r ? r.data : p;
}
async function call(client: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
  const res = (await client.callTool({ name, arguments: args })) as {
    structuredContent?: unknown;
    content?: Array<{ type: string; text?: string }>;
  };
  let data: unknown = res.structuredContent;
  if (data === undefined) {
    const text = res.content?.find((c) => c.type === "text")?.text;
    data = text ? JSON.parse(text) : null;
  }
  return unwrap(data);
}

async function main(): Promise<void> {
  const conn = await connectRobinhood({});
  try {
    const eq = parseEquityQuote(await call(conn.client, "get_equity_quotes", { symbols: ["SPY"] }), "SPY", Date.now(), "d");
    const atm = Math.round(Number(eq?.last ?? "0"));
    const exp = process.env.EXP ?? "2026-08-11";
    console.log(`SPY ~${eq?.last}, ATM ${atm}, testing expiration ${exp}`);
    const ref = await resolveContract(conn.client, { underlying: "SPY", expiration: exp, strike: atm, type: "call", state: "active" });
    console.log("resolved contract:", ref);
    if (!ref) {
      console.log("No active contract resolved for that expiration.");
      return;
    }
    const raw = await call(conn.client, "get_option_quotes", { instrument_ids: [ref.id] });
    console.log("RAW get_option_quotes:\n", JSON.stringify(raw, null, 2));
  } finally {
    await conn.close();
  }
}

main().catch((e) => {
  console.error("diag failed:", e);
  process.exitCode = 1;
});
