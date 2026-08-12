/**
 * Option data resolution + fetch for the options backtest.
 *
 * Resolves a specific contract (underlying, expiration, strike, type) to its
 * instrument UUID via get_option_instruments (passing an EXACT strike to avoid
 * the 100-per-page strike pagination), then pulls its intraday OHLC bars via
 * get_option_historicals. Historical backtests need EXPIRED contracts, so
 * `state` defaults to "expired". Read-only: no orders.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { parseHistoricals, type Bar } from "./bars.js";

export interface ContractRef {
  id: string;
  strike: number;
  type: "call" | "put";
  expiration: string;
}

function unwrap(payload: unknown): unknown {
  const p = payload as Record<string, unknown> | null;
  if (p && typeof p === "object" && !Array.isArray(p) && "data" in p && "guide" in p) return p.data;
  return payload;
}

async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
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
  return unwrap(data);
}

function pickArray(obj: unknown, ...keys: string[]): Record<string, unknown>[] {
  const rec = obj as Record<string, unknown> | null;
  for (const k of keys) {
    const v = rec?.[k];
    if (Array.isArray(v)) return v as Record<string, unknown>[];
  }
  return [];
}

/** Format a whole/decimal strike as the API's exact "NNN.NNNN" string. */
export function strikeString(strike: number): string {
  return strike.toFixed(4);
}

/**
 * Resolve one option contract to its instrument UUID. Tries the exact strike
 * first; if the API returns nothing (odd strike / off-grid), returns undefined.
 */
export async function resolveContract(
  client: Client,
  params: { underlying: string; expiration: string; strike: number; type: "call" | "put"; state?: "active" | "expired" },
): Promise<ContractRef | undefined> {
  const rows = pickArray(
    await callTool(client, "get_option_instruments", {
      chain_symbol: params.underlying,
      expiration_dates: params.expiration,
      type: params.type,
      state: params.state ?? "expired",
      strike_price: strikeString(params.strike),
    }),
    "instruments",
    "results",
  );
  const match = rows.find((r) => Number(r.strike_price) === params.strike) ?? rows[0];
  if (!match?.id) return undefined;
  return {
    id: String(match.id),
    strike: Number(match.strike_price),
    type: params.type,
    expiration: String(match.expiration_date ?? params.expiration),
  };
}

/** Fetch intraday OHLC bars for a resolved contract. */
export async function fetchContractBars(
  client: Client,
  instrumentId: string,
  startISO: string,
  endISO: string,
  interval = "5minute",
): Promise<Bar[]> {
  const data = await callTool(client, "get_option_historicals", {
    instrument_ids: [instrumentId],
    start_time: startISO,
    end_time: endISO,
    interval,
    bounds: "regular",
  });
  return parseHistoricals(data);
}
