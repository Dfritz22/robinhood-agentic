/**
 * Redundant cross-validation (docs/DESIGN.md §2.1, §3): combine two independent
 * QuoteProviders and only trust a snapshot when both agree within a tolerance.
 * Disagreement beyond `toleranceBps`, or either provider being unavailable,
 * flags the data as untrusted and returns undefined (fail-closed). This is the
 * mechanism behind the "data-loss / provider-disagreement pause" — the risk
 * engine then rejects on DATA_MISSING/STALE_DATA rather than trading blind.
 *
 * Typical use: primary = an external market-data API (high call volume),
 * secondary = Robinhood's own quote (ground truth for what will actually fill).
 */

import type { MarketSnapshot } from "../core/models.js";
import { parseMoneyToCents, bigMin } from "../core/money.js";
import type { QuoteProvider } from "./quoteProvider.js";

export interface CrossCheckOptions {
  /** Max allowed relative disagreement in basis points (e.g. 50n = 0.50%). */
  toleranceBps: bigint;
  source?: string;
}

export class CrossCheckQuoteProvider implements QuoteProvider {
  private readonly toleranceBps: bigint;
  private readonly source?: string;

  constructor(
    private readonly primary: QuoteProvider,
    private readonly secondary: QuoteProvider,
    options: CrossCheckOptions,
  ) {
    if (options.toleranceBps < 0n) throw new Error("toleranceBps must be >= 0");
    this.toleranceBps = options.toleranceBps;
    this.source = options.source;
  }

  async getSnapshot(symbol: string, now: number): Promise<MarketSnapshot | undefined> {
    const [a, b] = await Promise.all([
      this.primary.getSnapshot(symbol, now),
      this.secondary.getSnapshot(symbol, now),
    ]);

    // Both sources are required to trust the quote.
    if (!a || !b) return undefined;

    const ca = parseMoneyToCents(a.last);
    const cb = parseMoneyToCents(b.last);
    const reference = bigMin(ca, cb); // conservative: smaller base => larger ratio
    if (reference <= 0n) return undefined;

    const diff = ca > cb ? ca - cb : cb - ca;
    const disagreementBps = (diff * 10000n) / reference;
    if (disagreementBps > this.toleranceBps) return undefined;

    // Trust the primary's price; tag the combined source and the OLDER
    // receivedAt so staleness is judged against the weaker of the two feeds.
    return {
      ...a,
      source: this.source ?? `${a.source}+${b.source}`,
      receivedAt: Math.min(a.receivedAt, b.receivedAt),
    };
  }
}
