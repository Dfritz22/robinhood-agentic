/**
 * One-off diagnostic: dump the JSON input schemas of the Robinhood MCP tools
 * that the integration layer wraps, so the internal types are grounded in the
 * server's real contract. Read-only; issues no trades.
 *
 * Usage: npm run schemas   (writes mcp-schemas.json)
 */

import { writeFileSync } from "node:fs";
import { connectRobinhood } from "./mcp/connection.js";

try {
  process.loadEnvFile?.(".env");
} catch {
  // No .env — rely on ambient environment.
}

// Tools the MCP integration layer / risk gate care about first.
const OF_INTEREST = new Set([
  "get_accounts",
  "get_portfolio",
  "get_equity_positions",
  "get_equity_quotes",
  "get_equity_orders",
  "get_equity_historicals",
  "get_equity_technical_indicators",
  "get_index_quotes",
  "get_index_historicals",
  "review_equity_order",
  "place_equity_order",
  "cancel_equity_order",
  "get_option_positions",
  "get_option_quotes",
  "get_option_chains",
  "get_option_instruments",
  "get_option_historicals",
  "review_option_order",
  "place_option_order",
  "cancel_option_order",
  "search",
]);

async function main(): Promise<void> {
  console.log("Connecting to capture tool schemas ...");
  const { client, close } = await connectRobinhood({
    clientName: "Robinhood Agentic Agent",
  });

  const { tools } = await client.listTools();
  console.log(`\nServer exposes ${tools.length} tools:`);
  for (const t of tools) console.log(`  - ${t.name}`);
  const optionTools = tools.filter((t) => t.name.includes("option"));
  console.log(`\nOption-related tools: ${optionTools.length ? optionTools.map((t) => t.name).join(", ") : "(none)"}\n`);

  const selected = tools.filter((t) => OF_INTEREST.has(t.name));
  const out = Object.fromEntries(
    selected.map((t) => [
      t.name,
      { description: t.description, inputSchema: t.inputSchema },
    ]),
  );

  writeFileSync("mcp-schemas.json", JSON.stringify(out, null, 2));
  console.log(
    `Wrote schemas for ${selected.length}/${OF_INTEREST.size} tools to mcp-schemas.json`,
  );

  await close();
}

main().catch((err) => {
  console.error("\nSchema dump failed:");
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
