import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFillFromOrder } from "./fillEvent.js";
import { parseMoneyToCents, parseSharesToMicro } from "../core/money.js";

test("parses cumulative_quantity + average_price", () => {
  const fill = parseFillFromOrder({
    state: "filled",
    cumulative_quantity: "0.5",
    average_price: "210.00",
  });
  assert.ok(fill);
  assert.equal(fill!.filledQtyMicro, parseSharesToMicro("0.5"));
  assert.equal(fill!.priceCents, parseMoneyToCents("210.00"));
  assert.equal(fill!.notionalCents, parseMoneyToCents("105.00"));
  assert.equal(fill!.state, "filled");
});

test("prefers a per-execution breakdown with a quantity-weighted average", () => {
  const fill = parseFillFromOrder({
    order: {
      state: "filled",
      executions: [
        { quantity: "1", price: "100.00" },
        { quantity: "1", price: "200.00" },
      ],
    },
  });
  assert.ok(fill);
  assert.equal(fill!.filledQtyMicro, parseSharesToMicro("2"));
  assert.equal(fill!.notionalCents, parseMoneyToCents("300.00"));
  assert.equal(fill!.priceCents, parseMoneyToCents("150.00")); // weighted average
});

test("keeps price precision on a tiny fractional-share real fill", () => {
  // Real Robinhood $1 AAPL market buy: 0.003259 sh @ $306.749.
  const fill = parseFillFromOrder({
    order: {
      state: "filled",
      cumulative_quantity: "0.003259",
      average_price: "306.749000",
      executions: [{ quantity: "0.003259", price: "306.749000", timestamp: "2026-08-10T18:10:38.268Z" }],
    },
  });
  assert.ok(fill);
  assert.equal(fill!.filledQtyMicro, parseSharesToMicro("0.003259"));
  // Must be ~$306.75, NOT a value distorted by notional truncation.
  assert.equal(fill!.priceCents, parseMoneyToCents("306.749000"));
  assert.equal(fill!.state, "filled");
});

test("books cost basis from dollar_based_amount on a filled notional order", () => {
  // Real Robinhood $1 AAPL buy: paid $1.00 for 0.003259 sh => cost basis $306.84,
  // which matches the app (and differs from the $306.749 execution print).
  const fill = parseFillFromOrder({
    order: {
      state: "filled",
      cumulative_quantity: "0.003259",
      average_price: "306.749000",
      dollar_based_amount: { amount: "1.000000", currency_code: "USD" },
      executions: [{ quantity: "0.003259", price: "306.749000" }],
    },
  });
  assert.ok(fill);
  assert.equal(fill!.filledQtyMicro, parseSharesToMicro("0.003259"));
  assert.equal(fill!.notionalCents, parseMoneyToCents("1.00")); // exact cash charged
  assert.equal(fill!.priceCents, 30684n); // $1.00 / 0.003259 sh = $306.84
});

test("uses real proceeds (not requested notional) when a notional order is only partially filled", () => {
  const fill = parseFillFromOrder({
    order: {
      state: "partially_filled",
      cumulative_quantity: "0.001000",
      average_price: "306.749000",
      dollar_based_amount: { amount: "1.000000", currency_code: "USD" },
      executions: [{ quantity: "0.001000", price: "306.749000" }],
    },
  });
  assert.ok(fill);
  // dollar_based_amount ($1.00) must NOT be booked for a partial fill.
  assert.equal(fill!.filledQtyMicro, parseSharesToMicro("0.001000"));
  assert.equal(fill!.priceCents, parseMoneyToCents("306.749000"));
});

test("reads alternate field names and a nested orders[] list", () => {
  const fill = parseFillFromOrder({
    orders: [{ state: "filled", filled_quantity: "2", average_fill_price: "50.00" }],
  });
  assert.ok(fill);
  assert.equal(fill!.filledQtyMicro, parseSharesToMicro("2"));
  assert.equal(fill!.notionalCents, parseMoneyToCents("100.00"));
});

test("returns undefined when no genuine fill is reported (paper/sim shape)", () => {
  // SimulatedBrokerClient echoes state:"filled" but no executed qty/price.
  const fill = parseFillFromOrder({
    simulated: true,
    state: "filled",
    order_id: "paper-x",
    symbol: "AAPL",
    dollar_amount: "100.00",
  });
  assert.equal(fill, undefined);
});

test("returns undefined for zero cumulative quantity or missing price", () => {
  assert.equal(parseFillFromOrder({ state: "confirmed", cumulative_quantity: "0" }), undefined);
  assert.equal(parseFillFromOrder({ cumulative_quantity: "1" }), undefined); // no price
  assert.equal(parseFillFromOrder({}), undefined);
  assert.equal(parseFillFromOrder(null), undefined);
});
