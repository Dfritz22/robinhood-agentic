import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentState } from "./agentState.js";
import { parseMoneyToCents, formatCents } from "../core/money.js";

const START = parseMoneyToCents("10000.00"); // 1,000,000 cents
const SHARE = 1_000_000n; // one whole share in micro-shares

function fresh(): AgentState {
  return new AgentState(START);
}

test("a buy adds cost and shares but leaves equity unchanged", () => {
  const s = fresh();
  const out = s.recordFill({ symbol: "AAPL", side: "buy", qtyMicro: SHARE, notionalCents: 20000n });
  assert.equal(out.realizedPnlCents, 0n);
  assert.equal(s.positionValueCents("AAPL"), 20000n);
  assert.equal(s.positionQtyMicro("AAPL"), SHARE);
  assert.equal(s.virtualEquityCents(), START);
  assert.equal(s.dailyOrderCount(), 1);
  assert.deepEqual(s.heldSymbols(), ["AAPL"]);
});

test("a profitable full sell books realized gain and resets the loss streak", () => {
  const s = fresh();
  s.recordRealizedResult(false); // pretend a prior loss is on the books
  s.recordFill({ symbol: "AAPL", side: "buy", qtyMicro: SHARE, notionalCents: 20000n });
  const out = s.recordFill({ symbol: "AAPL", side: "sell", qtyMicro: SHARE, notionalCents: 25000n });

  assert.equal(out.realizedPnlCents, 5000n);
  assert.equal(formatCents(s.virtualEquityCents()), "10050.00");
  assert.equal(formatCents(s.highWaterMarkCents()), "10050.00");
  assert.equal(s.consecutiveLosses(), 0);
  assert.equal(s.dailyRealizedPnlCents(), 5000n);
  assert.deepEqual(s.heldSymbols(), []); // position fully closed
});

test("a losing sell reduces equity and increments the loss streak", () => {
  const s = fresh();
  s.recordFill({ symbol: "AAPL", side: "buy", qtyMicro: SHARE, notionalCents: 20000n });
  const out = s.recordFill({ symbol: "AAPL", side: "sell", qtyMicro: SHARE, notionalCents: 18000n });

  assert.equal(out.realizedPnlCents, -2000n);
  assert.equal(formatCents(s.virtualEquityCents()), "9980.00");
  // The high-water mark does not fall with equity.
  assert.equal(formatCents(s.highWaterMarkCents()), "10000.00");
  assert.equal(s.consecutiveLosses(), 1);
});

test("a partial sell releases cost proportionally", () => {
  const s = fresh();
  s.recordFill({ symbol: "AAPL", side: "buy", qtyMicro: SHARE, notionalCents: 20000n });
  // Sell half a share for $125 (avg cost of that half is $100).
  const out = s.recordFill({ symbol: "AAPL", side: "sell", qtyMicro: SHARE / 2n, notionalCents: 12500n });

  assert.equal(out.realizedPnlCents, 2500n);
  assert.equal(s.positionQtyMicro("AAPL"), SHARE / 2n);
  assert.equal(s.positionValueCents("AAPL"), 10000n);
  assert.equal(formatCents(s.virtualEquityCents()), "10025.00");
});

test("loss streak grows on losses and resets on the next gain", () => {
  const s = fresh();
  const buy = () => s.recordFill({ symbol: "AAPL", side: "buy", qtyMicro: SHARE, notionalCents: 20000n });
  buy();
  s.recordFill({ symbol: "AAPL", side: "sell", qtyMicro: SHARE, notionalCents: 19000n });
  buy();
  s.recordFill({ symbol: "AAPL", side: "sell", qtyMicro: SHARE, notionalCents: 19000n });
  assert.equal(s.consecutiveLosses(), 2);
  buy();
  s.recordFill({ symbol: "AAPL", side: "sell", qtyMicro: SHARE, notionalCents: 21000n });
  assert.equal(s.consecutiveLosses(), 0);
});

test("resetDaily clears daily counters but preserves equity, positions, and streak", () => {
  const s = fresh();
  s.recordFill({ symbol: "AAPL", side: "buy", qtyMicro: SHARE, notionalCents: 20000n });
  s.addDailyNotional(20000n);
  s.recordFill({ symbol: "AAPL", side: "sell", qtyMicro: SHARE / 2n, notionalCents: 8000n }); // loss
  const equityBefore = s.virtualEquityCents();

  s.resetDaily();
  assert.equal(s.dailyNotionalCents(), 0n);
  assert.equal(s.dailyRealizedPnlCents(), 0n);
  assert.equal(s.dailyOrderCount(), 0);
  // Non-daily state survives the boundary.
  assert.equal(s.virtualEquityCents(), equityBefore);
  assert.equal(s.consecutiveLosses(), 1);
  assert.equal(s.positionQtyMicro("AAPL"), SHARE / 2n);
});
