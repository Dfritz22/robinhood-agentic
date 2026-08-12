/**
 * Data ingestion layer (docs/DESIGN.md §2.1): acquire, normalize, and timestamp
 * market data into the internal MarketSnapshot the risk engine consumes.
 *
 * A QuoteProvider is the pluggable seam: the same interface backs Robinhood's
 * own quotes (McpQuoteProvider), an external market-data API (see
 * restQuoteProvider.ts, which typically allows more calls/min than the broker),
 * a redundant cross-check (see crossCheckProvider.ts), or a fixture
 * (StaticQuoteProvider) for paper/tests.
 *
 * Fail-closed rules baked in here:
 *  - NEVER fabricate or interpolate a missing price — return undefined instead.
 *  - Always tag source + receivedAt so downstream staleness checks can fire.
 *  - Providers must not throw into the control loop; unavailability => undefined.
 */

import type { MarketSnapshot } from "../core/models.js";
import type { BrokerClient } from "../mcp/brokerClient.js";

export interface QuoteProvider {
  /**
   * A trusted snapshot for `symbol`, or `undefined` when no trustworthy quote
   * is available. `now` is injected so receivedAt stays deterministic.
   */
  getSnapshot(symbol: string, now: number): Promise<MarketSnapshot | undefined>;
}

const POSITIVE_MONEY_RE = /^\d+(\.\d+)?$/;

/** Coerce a raw quote field into a canonical positive decimal string, or undefined. */
function normalizePrice(value: unknown): string | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return value.toString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!POSITIVE_MONEY_RE.test(trimmed)) return undefined;
    if (Number(trimmed) <= 0) return undefined;
    return trimmed;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Robinhood wraps each quote result as `{ quote: {...}, close: {...} }`, so the
 * price fields live under `.quote`. Unwrap that nesting; otherwise return the
 * record as-is (feeds that place price fields at the top level still work).
 */
function unwrapQuote(item: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(item);
  if (!rec) return undefined;
  return asRecord(rec.quote) ?? rec;
}

/** Pull the quote object for `symbol` out of the various shapes a feed returns. */
function locateQuote(data: unknown, symbol: string): Record<string, unknown> | undefined {
  const upper = symbol.toUpperCase();
  const rec = asRecord(data);

  const list = Array.isArray(data)
    ? data
    : Array.isArray(rec?.quotes)
      ? (rec!.quotes as unknown[])
      : Array.isArray(rec?.results)
        ? (rec!.results as unknown[])
        : undefined;

  if (list) {
    for (const item of list) {
      const q = unwrapQuote(item);
      const s = q?.symbol;
      if (typeof s === "string" && s.toUpperCase() === upper) return q;
    }
    // Single-symbol requests often return one unlabeled quote.
    if (list.length === 1) return unwrapQuote(list[0]);
    return undefined;
  }

  // Keyed-by-symbol map, or a bare quote object.
  if (rec) {
    const keyed = unwrapQuote(rec[upper]) ?? unwrapQuote(rec[symbol]);
    if (keyed && ("last" in keyed || "last_trade_price" in keyed || "price" in keyed)) return keyed;
    const nested = asRecord(rec.quote);
    if (nested) return nested;
    if ("last" in rec || "last_trade_price" in rec || "price" in rec) return rec;
  }
  return undefined;
}

const LAST_FIELDS = ["last_trade_price", "last_trade", "last", "price", "mark_price", "mark"];
const BID_FIELDS = ["bid_price", "bid", "bid_inside"];
const ASK_FIELDS = ["ask_price", "ask", "ask_inside"];

function firstPrice(quote: Record<string, unknown>, fields: string[]): string | undefined {
  for (const field of fields) {
    if (field in quote) {
      const normalized = normalizePrice(quote[field]);
      if (normalized) return normalized;
    }
  }
  return undefined;
}

/**
 * Normalize a raw equity-quote payload into a MarketSnapshot. Returns undefined
 * when no usable last price is present (never fabricates one).
 */
export function parseEquityQuote(
  data: unknown,
  symbol: string,
  now: number,
  source: string,
): MarketSnapshot | undefined {
  const quote = locateQuote(data, symbol);
  if (!quote) return undefined;

  const last = firstPrice(quote, LAST_FIELDS);
  if (!last) return undefined;

  const bid = firstPrice(quote, BID_FIELDS);
  const ask = firstPrice(quote, ASK_FIELDS);

  return {
    symbol: symbol.toUpperCase(),
    last,
    ...(bid ? { bid } : {}),
    ...(ask ? { ask } : {}),
    receivedAt: now,
    source,
  };
}

/** QuoteProvider backed by Robinhood's own quotes via the MCP broker. */
export class McpQuoteProvider implements QuoteProvider {
  private readonly source: string;

  constructor(private readonly broker: BrokerClient, options: { source?: string } = {}) {
    this.source = options.source ?? "robinhood-mcp";
  }

  async getSnapshot(symbol: string, now: number): Promise<MarketSnapshot | undefined> {
    try {
      const result = await this.broker.getEquityQuotes([symbol]);
      if (result.isError) return undefined;
      return parseEquityQuote(result.data, symbol, now, this.source);
    } catch {
      return undefined; // Provider unavailability must not break the loop.
    }
  }
}

/** A fixed-price provider for paper mode and tests. */
export class StaticQuoteProvider implements QuoteProvider {
  private readonly quotes: Map<string, { last: string; bid?: string; ask?: string }>;
  private readonly source: string;

  constructor(
    quotes: Record<string, { last: string; bid?: string; ask?: string }>,
    options: { source?: string } = {},
  ) {
    this.quotes = new Map(Object.entries(quotes).map(([k, v]) => [k.toUpperCase(), v]));
    this.source = options.source ?? "static";
  }

  getSnapshot(symbol: string, now: number): Promise<MarketSnapshot | undefined> {
    const q = this.quotes.get(symbol.toUpperCase());
    if (!q) return Promise.resolve(undefined);
    return Promise.resolve({
      symbol: symbol.toUpperCase(),
      last: q.last,
      ...(q.bid ? { bid: q.bid } : {}),
      ...(q.ask ? { ask: q.ask } : {}),
      receivedAt: now,
      source: this.source,
    });
  }
}
