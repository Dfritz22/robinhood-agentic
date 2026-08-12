# Robinhood Agentic — Connectivity Probe

First milestone: **prove we can connect to Robinhood's agentic MCP server** before
building any risk or execution logic. See [docs/DESIGN.md](docs/DESIGN.md) for the
full architecture. This directory currently contains only the read-only probe.

Connection (confirmed from the Robinhood app):

- **Transport:** Streamable HTTP
- **URL:** `https://agent.robinhood.com/mcp/trading`
- **Auth:** interactive OAuth (browser login)

## Step 1 — Enable agentic trading (Robinhood app, manual)

You must do this first; it can't be automated:

1. In the Robinhood app, create/enable the **Agentic Account** and fund it with a
   **small** test amount.
2. Set Robinhood's built-in **per-trade limit / budget** as low as allowed. These
   are the outer hard caps (broker-side half of our dual enforcement).

## Step 2 — Run the probe

```powershell
npm install
npm run probe
```

On first run a browser opens for OAuth; approve the connection and return to the
terminal. The script then prints the server name and lists the available MCP
tools with their required inputs. **No orders are placed.**

- Tokens are saved to `.rh-auth.json` (gitignored); later runs skip the browser.
- The MCP URL defaults to the official endpoint. Override it (or the callback
  port) by copying `.env.example` to `.env` if needed.

### Optional read-only tool call

Once you can see the tool list, set `READONLY_TOOL` in `.env` to the exact name of
a tool that only *reads* (e.g. positions/account info, no required input) to have
the probe invoke it and print the result.

## Safety notes

- The probe is strictly read-only: it connects, lists tools, and optionally calls
  one tool you explicitly name. It never places, cancels, or modifies orders.
- Never commit `.env` or `.rh-auth.json` (both gitignored). Only `.env.example`
  is tracked.
- OAuth is handled by a file-persisted client provider ([src/oauthProvider.ts](src/oauthProvider.ts))
  using PKCE + a loopback callback on `http://localhost:8090/callback`.
