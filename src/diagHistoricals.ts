/**
 * Read-only probe: fetch a small sample of real SPY OHLCV bars so the backtest
 * data model is grounded in the server's actual get_equity_historicals shape.
 * Issues no trades. Run: npx tsx src/diagHistoricals.ts
 */

import { connectRobinhood } from "./mcp/connection.js";

function unwrap(payload: unknown): unknown {
  if (
    typeof payload === "object" && payload !== null && !Array.isArray(payload) &&
    "data" in (payload as Record<string, unknown>) && "guide" in (payload as Record<string, unknown>)
  ) {
    return (payload as Record<string, unknown>).data;
  }
  return payload;
}

async function main(): Promise<void> {
  const conn = await connectRobinhood({});
  try {
    const start = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const res = (await conn.client.callTool({
      name: "get_equity_historicals",
      arguments: { symbols: ["SPY"], start_time: start, interval: "5minute", bounds: "regular" },
    })) as { structuredContent?: unknown; content?: Array<{ type: string; text?: string }>; isError?: boolean };

    let data: unknown = res.structuredContent;
    if (data === undefined) {
      const text = res.content?.find((c) => c.type === "text")?.text;
      data = text ? JSON.parse(text) : null;
    }
    data = unwrap(data);

    console.log("isError:", res.isError === true);
    console.log("top-level keys:", Object.keys(data as Record<string, unknown> ?? {}));
    const rec = data as Record<string, unknown>;
    // Find the array of series/bars wherever it lives.
    for (const [k, v] of Object.entries(rec)) {
      if (Array.isArray(v)) {
        console.log(`\narray at "${k}" (len ${v.length}); first element:`);
        console.log(JSON.stringify(v[0], null, 2).slice(0, 800));
        const first = v[0] as Record<string, unknown>;
        // If the series nests bars, drill one level.
        for (const [k2, v2] of Object.entries(first ?? {})) {
          if (Array.isArray(v2)) {
            console.log(`\n  nested bars at "${k2}" (len ${v2.length}); first 2 bars:`);
            console.log(JSON.stringify(v2.slice(0, 2), null, 2));
          }
        }
      }
    }
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error("historicals probe failed:", err);
  process.exitCode = 1;
});
