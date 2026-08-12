import { test } from "node:test";
import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpBrokerClient } from "./mcpBrokerClient.js";

/** Minimal Client stub whose callTool returns a fixed raw tool result. */
function clientReturning(result: unknown): Client {
  return { callTool: async () => result } as unknown as Client;
}

test("normalize unwraps the { data, guide } envelope from structuredContent", async () => {
  const broker = new McpBrokerClient(
    clientReturning({
      structuredContent: {
        data: { accounts: [{ account_number: "A1", agentic_allowed: true }] },
        guide: "present the list deterministically",
      },
    }),
  );
  const res = await broker.getAccounts();
  assert.equal(res.isError, false);
  assert.deepEqual(res.data, { accounts: [{ account_number: "A1", agentic_allowed: true }] });
});

test("normalize unwraps the envelope from JSON text content", async () => {
  const payload = JSON.stringify({ data: { positions: [] }, guide: "x" });
  const broker = new McpBrokerClient(clientReturning({ content: [{ type: "text", text: payload }] }));
  const res = await broker.getEquityPositions("A1");
  assert.deepEqual(res.data, { positions: [] });
});

test("normalize passes through a payload that is not enveloped", async () => {
  const broker = new McpBrokerClient(clientReturning({ structuredContent: { accounts: [] } }));
  const res = await broker.getAccounts();
  assert.deepEqual(res.data, { accounts: [] });
});
