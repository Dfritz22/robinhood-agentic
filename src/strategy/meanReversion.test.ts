import { test } from "node:test";
import assert from "node:assert/strict";
import { meanReversionSignal, type ScalperConfig } from "./meanReversion.js";

const base: ScalperConfig = {
  lookback: 5,
  entryThresholdBps: 100n,
  takeProfitBps: 50n,
  stopLossBps: 60n,
  maxHoldBars: 6,
  allowShort: true,
};

test("no signal until lookback closes are available", () => {
  assert.equal(meanReversionSignal([10000n, 10000n], base), null);
});

test("no signal when price is not stretched beyond the threshold", () => {
  assert.equal(meanReversionSignal([10000n, 10000n, 10000n, 10000n, 10005n], base), null);
});

test("fades a stretched DOWN move by going long", () => {
  const sig = meanReversionSignal([10000n, 10000n, 10000n, 10000n, 9800n], base);
  assert.ok(sig);
  assert.equal(sig!.direction, "long");
  assert.ok(sig!.deviationBps < 0n);
});

test("fades a stretched UP move by going short when allowShort", () => {
  const sig = meanReversionSignal([10000n, 10000n, 10000n, 10000n, 10200n], base);
  assert.ok(sig);
  assert.equal(sig!.direction, "short");
  assert.ok(sig!.deviationBps > 0n);
});

test("does not short when allowShort is false", () => {
  const cfg: ScalperConfig = { ...base, allowShort: false };
  assert.equal(meanReversionSignal([10000n, 10000n, 10000n, 10000n, 10200n], cfg), null);
});
