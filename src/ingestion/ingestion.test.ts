import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseEquityQuote,
  McpQuoteProvider,
  StaticQuoteProvider,
  type QuoteProvider,
} from "./quoteProvider.js";
import { CrossCheckQuoteProvider } from "./crossCheckProvider.js";
import { RestQuoteProvider } from "./restQuoteProvider.js";
import type { BrokerClient, BrokerResult } from "../mcp/brokerClient.js";
import type { MarketSnapshot } from "../core/models.js";

const NOW = 1_770_000_000_000;

test("parseEquityQuote reads last from common field names", () => {
  const snap = parseEquityQuote(
    { quotes: [{ symbol: "AAPL", last_trade_price: "201.50", bid_price: "201.40", ask_price: "201.60" }] },
    "AAPL",
    NOW,
    "test",
  );
  assert.ok(snap);
  assert.equal(snap!.symbol, "AAPL");
  assert.equal(snap!.last, "201.50");
  assert.equal(snap!.bid, "201.40");
  assert.equal(snap!.ask, "201.60");
  assert.equal(snap!.receivedAt, NOW);
  assert.equal(snap!.source, "test");
});

test("parseEquityQuote handles a bare/unlabeled single quote and numeric prices", () => {
  const snap = parseEquityQuote({ price: 199.99 }, "MSFT", NOW, "test");
  assert.ok(snap);
  assert.equal(snap!.last, "199.99");
});

test("parseEquityQuote reads the real Robinhood results[].quote nesting", () => {
  const snap = parseEquityQuote(
    {
      results: [
        {
          quote: {
            symbol: "AAPL",
            last_trade_price: "306.760000",
            bid_price: "306.750000",
            ask_price: "306.770000",
          },
          close: { symbol: "AAPL", price: "313.33" },
        },
      ],
    },
    "AAPL",
    NOW,
    "test",
  );
  assert.ok(snap);
  assert.equal(snap!.symbol, "AAPL");
  assert.equal(snap!.last, "306.760000");
  assert.equal(snap!.bid, "306.750000");
  assert.equal(snap!.ask, "306.770000");
});

test("parseEquityQuote returns undefined when no usable price (never fabricates)", () => {
  assert.equal(parseEquityQuote({ quotes: [{ symbol: "AAPL" }] }, "AAPL", NOW, "test"), undefined);
  assert.equal(parseEquityQuote({ quotes: [{ symbol: "AAPL", last: "0" }] }, "AAPL", NOW, "test"), undefined);
  assert.equal(parseEquityQuote({ quotes: [{ symbol: "AAPL", last: "n/a" }] }, "AAPL", NOW, "test"), undefined);
  assert.equal(parseEquityQuote({ quotes: [] }, "AAPL", NOW, "test"), undefined);
});

function brokerReturning(data: unknown, isError = false): BrokerClient {
  const result: BrokerResult = { data, isError };
  return new Proxy({} as BrokerClient, {
    get(_t, prop) {
      if (prop === "getEquityQuotes") return () => Promise.resolve(result);
      return () => Promise.reject(new Error(`unexpected call: ${String(prop)}`));
    },
  });
}

test("McpQuoteProvider maps broker quotes to a snapshot", async () => {
  const provider = new McpQuoteProvider(
    brokerReturning({ quotes: [{ symbol: "AAPL", last_trade_price: "200.00" }] }),
  );
  const snap = await provider.getSnapshot("AAPL", NOW);
  assert.ok(snap);
  assert.equal(snap!.last, "200.00");
  assert.equal(snap!.source, "robinhood-mcp");
});

test("McpQuoteProvider returns undefined on broker error", async () => {
  const provider = new McpQuoteProvider(brokerReturning({}, true));
  assert.equal(await provider.getSnapshot("AAPL", NOW), undefined);
});

test("StaticQuoteProvider serves fixtures and undefined for unknown symbols", async () => {
  const provider = new StaticQuoteProvider({ AAPL: { last: "200.00" } });
  assert.equal((await provider.getSnapshot("aapl", NOW))!.last, "200.00");
  assert.equal(await provider.getSnapshot("TSLA", NOW), undefined);
});

test("CrossCheck trusts agreeing sources within tolerance", async () => {
  const primary = new StaticQuoteProvider({ AAPL: { last: "200.00" } }, { source: "ext" });
  const secondary = new StaticQuoteProvider({ AAPL: { last: "200.10" } }, { source: "rh" });
  const xcheck = new CrossCheckQuoteProvider(primary, secondary, { toleranceBps: 50n });
  const snap = await xcheck.getSnapshot("AAPL", NOW);
  assert.ok(snap);
  assert.equal(snap!.last, "200.00"); // primary price
  assert.equal(snap!.source, "ext+rh");
});

test("CrossCheck rejects (undefined) when sources disagree beyond tolerance", async () => {
  const primary = new StaticQuoteProvider({ AAPL: { last: "200.00" } });
  const secondary = new StaticQuoteProvider({ AAPL: { last: "205.00" } });
  const xcheck = new CrossCheckQuoteProvider(primary, secondary, { toleranceBps: 50n });
  assert.equal(await xcheck.getSnapshot("AAPL", NOW), undefined);
});

test("CrossCheck rejects when either source is unavailable", async () => {
  const primary = new StaticQuoteProvider({ AAPL: { last: "200.00" } });
  const secondary = new StaticQuoteProvider({}); // no data
  const xcheck = new CrossCheckQuoteProvider(primary, secondary, { toleranceBps: 100n });
  assert.equal(await xcheck.getSnapshot("AAPL", NOW), undefined);
});

test("CrossCheck uses the older receivedAt of the two feeds", async () => {
  const primary: QuoteProvider = {
    getSnapshot: () =>
      Promise.resolve<MarketSnapshot>({ symbol: "AAPL", last: "200.00", receivedAt: NOW, source: "ext" }),
  };
  const secondary: QuoteProvider = {
    getSnapshot: () =>
      Promise.resolve<MarketSnapshot>({ symbol: "AAPL", last: "200.00", receivedAt: NOW - 500, source: "rh" }),
  };
  const xcheck = new CrossCheckQuoteProvider(primary, secondary, { toleranceBps: 10n });
  const snap = await xcheck.getSnapshot("AAPL", NOW);
  assert.equal(snap!.receivedAt, NOW - 500);
});

test("RestQuoteProvider fetches and maps via injected fetch", async () => {
  const fakeFetch = (async () =>
    new Response(JSON.stringify({ c: 200.25 }), { status: 200 })) as unknown as typeof fetch;
  const provider = new RestQuoteProvider({
    source: "finnhub",
    buildUrl: (s) => `https://example.test/quote?symbol=${s}`,
    parse: (body) => ({ last: (body as { c: number }).c }),
    fetchImpl: fakeFetch,
  });
  const snap = await provider.getSnapshot("AAPL", NOW);
  assert.ok(snap);
  assert.equal(snap!.last, "200.25");
  assert.equal(snap!.source, "finnhub");
});

test("RestQuoteProvider returns undefined on non-200 and on network error", async () => {
  const notOk = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
  const p1 = new RestQuoteProvider({
    source: "x",
    buildUrl: () => "https://example.test",
    parse: () => ({ last: "1.00" }),
    fetchImpl: notOk,
  });
  assert.equal(await p1.getSnapshot("AAPL", NOW), undefined);

  const throws = (async () => {
    throw new Error("network down");
  }) as unknown as typeof fetch;
  const p2 = new RestQuoteProvider({
    source: "x",
    buildUrl: () => "https://example.test",
    parse: () => ({ last: "1.00" }),
    fetchImpl: throws,
  });
  assert.equal(await p2.getSnapshot("AAPL", NOW), undefined);
});
