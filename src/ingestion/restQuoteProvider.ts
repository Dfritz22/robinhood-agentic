/**
 * Generic external REST market-data adapter (docs/DESIGN.md §2.1). This is the
 * drop-in for a third-party provider (Polygon, Finnhub, Alpaca, Tradier, IEX,
 * ...) that typically permits far more requests per minute than the broker.
 *
 * It is vendor-agnostic: you supply `buildUrl` and a `parse` function that maps
 * the vendor's JSON to { last, bid?, ask? }. Auth is just a header. A hard
 * per-request timeout guarantees the control loop never blocks indefinitely,
 * and any failure (network, non-200, unparseable, missing price) resolves to
 * undefined — fail-closed, never a fabricated price or a thrown exception.
 */

import type { MarketSnapshot } from "../core/models.js";
import type { QuoteProvider } from "./quoteProvider.js";

export interface ParsedQuote {
  last: string | number;
  bid?: string | number;
  ask?: string | number;
}

export interface RestQuoteProviderOptions {
  source: string;
  buildUrl: (symbol: string) => string;
  /** Map the vendor's response body to a quote, or undefined if unusable. */
  parse: (body: unknown, symbol: string) => ParsedQuote | undefined;
  headers?: Record<string, string>;
  /** Per-request timeout in ms (default 2000). */
  timeoutMs?: number;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

const POSITIVE_MONEY_RE = /^\d+(\.\d+)?$/;

function normalizePrice(value: string | number | undefined): string | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value.toString() : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return POSITIVE_MONEY_RE.test(trimmed) && Number(trimmed) > 0 ? trimmed : undefined;
  }
  return undefined;
}

export class RestQuoteProvider implements QuoteProvider {
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: RestQuoteProviderOptions) {
    this.timeoutMs = options.timeoutMs ?? 2000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async getSnapshot(symbol: string, now: number): Promise<MarketSnapshot | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.options.buildUrl(symbol), {
        headers: this.options.headers,
        signal: controller.signal,
      });
      if (!response.ok) return undefined;

      const body: unknown = await response.json();
      const parsed = this.options.parse(body, symbol);
      if (!parsed) return undefined;

      const last = normalizePrice(parsed.last);
      if (!last) return undefined;

      const bid = normalizePrice(parsed.bid);
      const ask = normalizePrice(parsed.ask);

      return {
        symbol: symbol.toUpperCase(),
        last,
        ...(bid ? { bid } : {}),
        ...(ask ? { ask } : {}),
        receivedAt: now,
        source: this.options.source,
      };
    } catch {
      return undefined; // timeout / network / parse error => fail-closed
    } finally {
      clearTimeout(timer);
    }
  }
}
