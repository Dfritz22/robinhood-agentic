import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyBps,
  formatCents,
  fractionToBps,
  parseMoneyToCents,
} from "./money.js";

test("parseMoneyToCents parses and rounds half-up to cents", () => {
  assert.equal(parseMoneyToCents("10000.00"), 1000000n);
  assert.equal(parseMoneyToCents("0.01"), 1n);
  assert.equal(parseMoneyToCents("1"), 100n);
  assert.equal(parseMoneyToCents("1.005"), 101n); // rounds up
  assert.equal(parseMoneyToCents("1.004"), 100n); // rounds down
  assert.equal(parseMoneyToCents(250), 25000n);
});

test("parseMoneyToCents rejects non-money strings", () => {
  assert.throws(() => parseMoneyToCents("-1"));
  assert.throws(() => parseMoneyToCents("abc"));
  assert.throws(() => parseMoneyToCents("1.2.3"));
});

test("formatCents round-trips", () => {
  assert.equal(formatCents(1000000n), "10000.00");
  assert.equal(formatCents(5n), "0.05");
  assert.equal(formatCents(0n), "0.00");
  assert.equal(formatCents(100n), "1.00");
});

test("fractionToBps converts fractions to basis points", () => {
  assert.equal(fractionToBps(0.01), 100n);
  assert.equal(fractionToBps(0.1), 1000n);
  assert.equal(fractionToBps("0.15"), 1500n);
  assert.equal(fractionToBps(1), 10000n);
});

test("applyBps floors (conservative sizing)", () => {
  assert.equal(applyBps(1000000n, 100n), 10000n); // 1% of $10000 = $100
  assert.equal(applyBps(999n, 1n), 0n); // floors down, never rounds size up
});
