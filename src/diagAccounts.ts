/**
 * One-off diagnostic: connect and print the SHAPE of get_accounts so we can see
 * the real field names (esp. the agentic flag) without dumping full account
 * numbers. Read-only. Run: npx tsx src/diagAccounts.ts
 */

import { connectRobinhood } from "./mcp/connection.js";
import { McpBrokerClient } from "./mcp/mcpBrokerClient.js";

function redact(v: unknown): unknown {
  if (typeof v === "string" && v.length > 6) return `${v.slice(0, 3)}…${v.slice(-2)}`;
  return v;
}

async function main(): Promise<void> {
  const conn = await connectRobinhood({});
  try {
    const broker = new McpBrokerClient(conn.client);
    const res = await broker.getAccounts();
    console.log("isError:", res.isError);
    const data = res.data as Record<string, unknown>;
    console.log("top-level keys:", Object.keys(data ?? {}));

    // The real MCP response appears to wrap the payload in { data, guide }.
    const inner = (data?.data ?? data) as Record<string, unknown>;
    console.log("inner type:", Array.isArray(inner) ? "array" : typeof inner);
    if (inner && !Array.isArray(inner)) console.log("inner keys:", Object.keys(inner));
    if (typeof data?.guide === "string") console.log("guide:", (data.guide as string).slice(0, 300));

    const list =
      (Array.isArray(inner) && inner) ||
      (Array.isArray(inner?.accounts) && (inner.accounts as unknown[])) ||
      (Array.isArray(inner?.results) && (inner.results as unknown[])) ||
      [];
    console.log("account count:", list.length);

    list.forEach((acct, i) => {
      const a = acct as Record<string, unknown>;
      console.log(`\naccount[${i}] keys:`, Object.keys(a));
      for (const [k, v] of Object.entries(a)) {
        if (/agent|allow|level|type|number|cap|limit|notional|status/i.test(k)) {
          console.log(`  ${k} =`, typeof v === "object" ? v : redact(v));
        }
      }
    });
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error("diag failed:", err);
  process.exitCode = 1;
});
