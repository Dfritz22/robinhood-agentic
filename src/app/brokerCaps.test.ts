import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBrokerCaps, verifyBrokerCaps, assertBrokerCapsAllowed } from "./brokerCaps.js";
import { DEFAULT_RAW_CONFIG, normalizeRiskConfig, type RawRiskConfig } from "../config/riskConfig.js";
import { parseMoneyToCents } from "../core/money.js";

// Defaults: agent max_order_notional $250, max_daily_notional $1000.
function cfg(overrides: Partial<RawRiskConfig["risk"]> = {}) {
  return normalizeRiskConfig({
    ...DEFAULT_RAW_CONFIG,
    risk: { ...DEFAULT_RAW_CONFIG.risk, ...overrides },
  });
}

function accounts(fields: Record<string, unknown>) {
  return { accounts: [{ account_number: "A1", agentic_allowed: true, ...fields }] };
}

test("parseBrokerCaps reads caps from flat account fields", () => {
  const caps = parseBrokerCaps(
    accounts({ max_order_notional: "500.00", max_daily_notional: "2000.00" }),
  );
  assert.equal(caps.maxOrderNotionalCents, parseMoneyToCents("500.00"));
  assert.equal(caps.maxDailyNotionalCents, parseMoneyToCents("2000.00"));
});

test("parseBrokerCaps reads caps from a nested container and alt names", () => {
  const caps = parseBrokerCaps(
    accounts({ agentic: { per_order_limit: 300, daily_limit: 1500 } }),
  );
  assert.equal(caps.maxOrderNotionalCents, parseMoneyToCents("300.00"));
  assert.equal(caps.maxDailyNotionalCents, parseMoneyToCents("1500.00"));
});

test("parseBrokerCaps returns empty when nothing recognizable is present", () => {
  const caps = parseBrokerCaps(accounts({ type: "individual" }));
  assert.equal(caps.maxOrderNotionalCents, undefined);
  assert.equal(caps.maxDailyNotionalCents, undefined);
});

test("parseBrokerCaps ignores non-agentic accounts and garbage values", () => {
  const caps = parseBrokerCaps({
    accounts: [
      { account_number: "A0", agentic_allowed: false, max_order_notional: "10.00" },
      { account_number: "A1", agentic_allowed: true, max_order_notional: "not-money" },
    ],
  });
  assert.deepEqual(caps, {});
});

test("verifyBrokerCaps: agent within broker caps is ok and discoverable", () => {
  const report = verifyBrokerCaps(
    accounts({ max_order_notional: "500.00", max_daily_notional: "2000.00" }),
    cfg(),
  );
  assert.equal(report.ok, true);
  assert.equal(report.discoverable, true);
  assert.equal(report.violations.length, 0);
});

test("verifyBrokerCaps: agent order cap exceeding broker is a violation", () => {
  const report = verifyBrokerCaps(
    accounts({ max_order_notional: "100.00", max_daily_notional: "2000.00" }),
    cfg(), // agent order cap $250 > broker $100
  );
  assert.equal(report.ok, false);
  assert.equal(report.violations.length, 1);
  assert.match(report.violations[0]!, /max_order_notional/);
});

test("verifyBrokerCaps: agent daily cap exceeding broker is a violation", () => {
  const report = verifyBrokerCaps(
    accounts({ max_daily_notional: "500.00" }),
    cfg(), // agent daily cap $1000 > broker $500
  );
  assert.equal(report.ok, false);
  assert.match(report.violations[0]!, /max_daily_notional/);
});

test("verifyBrokerCaps: unqueryable caps are ok but not discoverable", () => {
  const report = verifyBrokerCaps(accounts({}), cfg());
  assert.equal(report.discoverable, false);
  assert.equal(report.ok, true);
});

test("assertBrokerCapsAllowed: paper/manual never refuse", () => {
  const report = verifyBrokerCaps(accounts({ max_order_notional: "1.00" }), cfg());
  assert.equal(report.ok, false); // agent exceeds
  // But non-autonomous modes are never gated on caps.
  assert.doesNotThrow(() => assertBrokerCapsAllowed(report, "paper", false));
  assert.doesNotThrow(() => assertBrokerCapsAllowed(report, "manual", false));
});

test("assertBrokerCapsAllowed: autonomous refuses on a violation", () => {
  const report = verifyBrokerCaps(accounts({ max_order_notional: "1.00" }), cfg());
  assert.throws(() => assertBrokerCapsAllowed(report, "autonomous", false), /verification failed/);
});

test("assertBrokerCapsAllowed: autonomous refuses unverifiable caps unless acknowledged", () => {
  const report = verifyBrokerCaps(accounts({}), cfg()); // not discoverable
  assert.throws(() => assertBrokerCapsAllowed(report, "autonomous", false), /not queryable/);
  // Operator explicitly accepts responsibility.
  assert.doesNotThrow(() => assertBrokerCapsAllowed(report, "autonomous", true));
});

test("assertBrokerCapsAllowed: autonomous proceeds when caps verify", () => {
  const report = verifyBrokerCaps(
    accounts({ max_order_notional: "500.00", max_daily_notional: "2000.00" }),
    cfg(),
  );
  assert.doesNotThrow(() => assertBrokerCapsAllowed(report, "autonomous", false));
});
