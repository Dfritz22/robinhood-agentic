/**
 * Read-only connectivity probe for the Robinhood agentic MCP server.
 *
 * Purpose: prove we can (1) reach the server, (2) complete the OAuth flow, and
 * (3) enumerate the available MCP tools. It does NOT place, cancel, or modify
 * any order. This is the "does the pipe work?" step from docs/DESIGN.md, run
 * before any risk/execution code is built.
 *
 * Server + transport (confirmed from the Robinhood app):
 *   Streamable HTTP at https://agent.robinhood.com/mcp/trading, OAuth login.
 *
 * Usage:
 *   1. In the Robinhood app, create + fund an Agentic Account and set low
 *      per-trade / budget limits.
 *   2. npm install
 *   3. npm run probe
 *   4. A browser opens to authorize; approve, then return to the terminal.
 *
 * The first run registers an OAuth client and stores tokens in .rh-auth.json
 * (gitignored). Later runs reuse the refresh token and skip the browser step.
 *
 * Optional: set READONLY_TOOL in .env to the exact name of a read-only tool
 * (e.g. one that returns positions/account info and takes no required input)
 * to also invoke it and print the result.
 */

import { connectRobinhood } from "./mcp/connection.js";

// Load .env if present (Node >= 20.12). Non-fatal if the file is missing.
try {
  process.loadEnvFile?.(".env");
} catch {
  // No .env file — rely on the ambient environment instead.
}

const readonlyTool = process.env.READONLY_TOOL?.trim();

async function main(): Promise<void> {
  console.log("Connecting to Robinhood MCP ...");
  const { client, close } = await connectRobinhood({
    clientName: "Robinhood Agentic Probe",
  });

  const info = client.getServerVersion();
  console.log(info ? `Connected. Server: ${info.name} v${info.version}` : "Connected.");

  const { tools } = await client.listTools();
  console.log(`\nDiscovered ${tools.length} tool(s):\n`);
  for (const tool of tools) {
    const required =
      (tool.inputSchema?.required as string[] | undefined)?.join(", ") ?? "none";
    console.log(`  • ${tool.name}`);
    if (tool.description) console.log(`      ${tool.description}`);
    console.log(`      required input: ${required}`);
  }

  if (readonlyTool) {
    console.log(`\nInvoking read-only tool "${readonlyTool}" with empty args ...`);
    const result = await client.callTool({ name: readonlyTool, arguments: {} });
    console.log(JSON.stringify(result, null, 2));
  }

  await close();
  console.log("\nProbe complete. Connectivity verified.");
}

main().catch((err) => {
  console.error("\nProbe failed:");
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
