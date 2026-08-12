/**
 * Shared core for the live SPY tape recorder + daemon (READ-ONLY, no orders).
 * Resolves the near-ATM option chain, polls the real-time equity + option
 * quotes, and normalizes them into a compact JSONL row. Both the one-shot
 * recorder (tapeRecorder.ts) and the unattended data-mining daemon
 * (tapeDaemon.ts) build on these so the parsing stays in one place.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { parseEquityQuote } from "../ingestion/quoteProvider.js";
import { resolveContract, type ContractRef } from "../backtest/optionData.js";

export interface OptQuote {
  bid?: string;
  ask?: string;
  mark?: string;
  last?: string;
  delta?: string;
  theta?: string;
  gamma?: string;
  iv?: string;
  vol?: string;
}

export interface TapeRow {
  t: number;
  iso: string;
  spy: { bid?: string; ask?: string; last: string } | null;
  opts: ({ strike: number; type: "call" | "put" } & OptQuote)[];
}

function unwrap(payload: unknown): unknown {
  const p = payload as Record<string, unknown> | null;
  if (p && typeof p === "object" && !Array.isArray(p) && "data" in p && "guide" in p) return p.data;
  return payload;
}

export async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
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

/** Canonical decimal string (allows negatives for theta/put-delta), else undefined. */
export function num(v: unknown): string | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : undefined;
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return v.trim();
  return undefined;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
function idOf(row: Record<string, unknown>): string | undefined {
  const direct = row.instrument_id ?? row.id;
  if (typeof direct === "string" && UUID_RE.test(direct)) return direct.toLowerCase();
  const url = row.instrument;
  if (typeof url === "string") return url.match(UUID_RE)?.[0]?.toLowerCase();
  return undefined;
}

/** Map get_option_quotes results to {id -> quote}; unwraps the nested `.quote`. */
export function parseOptionQuotes(data: unknown, ids: string[]): Map<string, OptQuote> {
  const rec = data as Record<string, unknown> | null;
  const list = Array.isArray(data)
    ? (data as Record<string, unknown>[])
    : Array.isArray(rec?.results)
      ? (rec!.results as Record<string, unknown>[])
      : Array.isArray(rec?.quotes)
        ? (rec!.quotes as Record<string, unknown>[])
        : [];
  const out = new Map<string, OptQuote>();
  list.forEach((item, i) => {
    const inner = item.quote as Record<string, unknown> | undefined;
    const row = inner && typeof inner === "object" ? inner : item;
    const id = idOf(row) ?? ids[i];
    if (!id) return;
    out.set(id.toLowerCase(), {
      bid: num(row.bid_price ?? row.bid),
      ask: num(row.ask_price ?? row.ask),
      mark: num(row.adjusted_mark_price ?? row.mark_price ?? row.mark),
      last: num(row.last_trade_price ?? row.last),
      delta: num(row.delta),
      theta: num(row.theta),
      gamma: num(row.gamma),
      iv: num(row.implied_volatility ?? row.iv),
      vol: num(row.volume),
    });
  });
  return out;
}

/** Current spot (last trade price) for `symbol`, or undefined if unavailable. */
export async function seedSpot(client: Client, symbol: string): Promise<number | undefined> {
  const snap = parseEquityQuote(
    await callTool(client, "get_equity_quotes", { symbols: [symbol] }),
    symbol,
    Date.now(),
    "robinhood-mcp",
  );
  const spot = snap ? Number(snap.last) : NaN;
  return Number.isFinite(spot) && spot > 0 ? spot : undefined;
}

/** Resolve ATM +/- `wings` strikes (call+put) to active contract instruments. */
export async function resolveChain(
  client: Client,
  symbol: string,
  expiration: string,
  atm: number,
  wings: number,
): Promise<ContractRef[]> {
  const refs: ContractRef[] = [];
  for (let k = -wings; k <= wings; k++) {
    for (const type of ["call", "put"] as const) {
      const ref = await resolveContract(client, { underlying: symbol, expiration, strike: atm + k, type, state: "active" });
      if (ref) refs.push(ref);
    }
  }
  return refs;
}

/** Poll one synchronized equity+option snapshot into a TapeRow. */
export async function fetchTick(client: Client, symbol: string, refs: ContractRef[]): Promise<TapeRow> {
  const ids = refs.map((r) => r.id.toLowerCase());
  const [eqRaw, optRaw] = await Promise.all([
    callTool(client, "get_equity_quotes", { symbols: [symbol] }),
    ids.length ? callTool(client, "get_option_quotes", { instrument_ids: ids }) : Promise.resolve(null),
  ]);
  const t = Date.now();
  const eq = parseEquityQuote(eqRaw, symbol, t, "robinhood-mcp");
  const optMap = ids.length ? parseOptionQuotes(optRaw, ids) : new Map<string, OptQuote>();
  const opts = refs.map((r) => ({ strike: r.strike, type: r.type, ...(optMap.get(r.id.toLowerCase()) ?? {}) }));
  return {
    t,
    iso: new Date(t).toISOString(),
    spy: eq ? { bid: eq.bid, ask: eq.ask, last: eq.last } : null,
    opts,
  };
}

/** Append a row as one JSONL line, creating the parent directory if needed. */
export function appendRow(path: string, row: TapeRow): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(row) + "\n");
}
