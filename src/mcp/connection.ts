/**
 * Reusable connection to the Robinhood agentic MCP server.
 *
 * Encapsulates the OAuth flow (browser + loopback callback), the persisted
 * token store, and the connect/retry dance so callers just get a ready
 * `Client`. This is the transport foundation the MCP integration layer
 * (BrokerClient) and diagnostic scripts build on.
 *
 * This module performs NO risk or sizing logic and issues NO trades. It only
 * establishes an authenticated MCP session.
 */

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import { FileOAuthClientProvider } from "../oauthProvider.js";

export const DEFAULT_SERVER_URL = "https://agent.robinhood.com/mcp/trading";

export interface ConnectOptions {
  /** MCP endpoint. Defaults to env `ROBINHOOD_MCP_URL` then the official URL. */
  serverUrl?: string;
  /** Loopback OAuth callback port. Defaults to env `OAUTH_CALLBACK_PORT` or 8090. */
  callbackPort?: number;
  /** Path to the persisted token store. Defaults to `.rh-auth.json`. */
  tokenStore?: string;
  /** MCP client name reported to the server. */
  clientName?: string;
  /** MCP client version reported to the server. */
  clientVersion?: string;
  /** Called with the authorization URL when interactive login is required. */
  onAuthUrl?: (url: string) => void;
}

export interface RobinhoodConnection {
  /** The connected MCP client. */
  client: Client;
  /** Closes the transport and client. */
  close(): Promise<void>;
}

function openBrowser(url: string): void {
  // Pass the URL as a single spawn argument (no shell) so query strings with
  // '&' are not split. On Windows, cmd's `start` mangles '&', so use rundll32.
  const [cmd, args] =
    process.platform === "win32"
      ? (["rundll32", ["url.dll,FileProtocolHandler", url]] as const)
      : process.platform === "darwin"
        ? (["open", [url]] as const)
        : (["xdg-open", [url]] as const);
  try {
    spawn(cmd, [...args], { stdio: "ignore", detached: true }).unref();
  } catch {
    // Ignore — the URL is also surfaced via onAuthUrl for manual opening.
  }
}

/** Starts a temporary loopback server to capture the OAuth authorization code. */
function waitForAuthCode(callbackPort: number, callbackUrl: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((req, res) => {
      if (req.url === "/favicon.ico") {
        res.writeHead(404);
        res.end();
        return;
      }
      const url = new URL(req.url ?? "", "http://localhost");
      const code = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      if (code) {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<html><body><h1>Authorization complete.</h1>" +
            "<p>You can close this tab and return to the terminal.</p></body></html>",
        );
        resolvePromise(code);
        setTimeout(() => server.close(), 1000);
      } else {
        res.writeHead(400, { "Content-Type": "text/html" });
        res.end(
          `<html><body><h1>Authorization failed</h1><p>${error ?? "no code"}</p></body></html>`,
        );
        reject(new Error(`OAuth authorization failed: ${error ?? "no code returned"}`));
        setTimeout(() => server.close(), 1000);
      }
    });
    server.listen(callbackPort, () => {
      console.log(`Waiting for OAuth callback on ${callbackUrl} ...`);
    });
    server.on("error", reject);
  });
}

/**
 * Establishes an authenticated MCP session with Robinhood. First run performs
 * dynamic client registration + browser OAuth; later runs reuse the stored
 * refresh token and connect silently.
 */
export async function connectRobinhood(
  opts: ConnectOptions = {},
): Promise<RobinhoodConnection> {
  const serverUrl =
    opts.serverUrl ??
    process.env.ROBINHOOD_MCP_URL?.trim() ??
    DEFAULT_SERVER_URL;
  const callbackPort = opts.callbackPort ?? Number(process.env.OAUTH_CALLBACK_PORT ?? 8090);
  const callbackUrl = `http://localhost:${callbackPort}/callback`;
  const tokenStore = resolve(opts.tokenStore ?? ".rh-auth.json");

  const clientMetadata: OAuthClientMetadata = {
    client_name: opts.clientName ?? "Robinhood Agentic Agent",
    redirect_uris: [callbackUrl],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };

  const provider = new FileOAuthClientProvider(
    callbackUrl,
    clientMetadata,
    tokenStore,
    (authUrl) => {
      const asString = authUrl.toString();
      if (opts.onAuthUrl) {
        opts.onAuthUrl(asString);
      } else {
        console.log(`\nOpening browser to authorize:\n  ${asString}\n`);
        openBrowser(asString);
      }
    },
  );

  const client = new Client({
    name: opts.clientName ?? "robinhood-agentic-agent",
    version: opts.clientVersion ?? "0.1.0",
  });

  const makeTransport = () =>
    new StreamableHTTPClientTransport(new URL(serverUrl), { authProvider: provider });

  let transport = makeTransport();
  try {
    await client.connect(transport);
  } catch (err) {
    if (!(err instanceof UnauthorizedError)) throw err;
    // The SDK invoked redirectToAuthorization (browser opened). Capture the code.
    const code = await waitForAuthCode(callbackPort, callbackUrl);
    await transport.finishAuth(code);
    // Reconnect with a fresh transport now that tokens are persisted.
    transport = makeTransport();
    await client.connect(transport);
  }

  return {
    client,
    close: async () => {
      await transport.close();
      await client.close();
    },
  };
}
