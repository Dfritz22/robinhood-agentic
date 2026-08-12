import { test } from "node:test";
import assert from "node:assert/strict";
import { settleSpread, netCreditCents, maxLossPerShareCents, intrinsicCents, type SpreadLeg } from "./creditSpread.js";

// Iron condor on a ~$630 SPY: short 627p/633c, long 625p/635c, $2 wings.
// Real-ish entry premiums (per share, cents): short legs richer than long wings.
const condor: SpreadLeg[] = [
  { side: "short", type: "put", strikeCents: 627_00n, entryPremiumCents: 60n },
  { side: "long", type: "put", strikeCents: 625_00n, entryPremiumCents: 30n },
  { side: "short", type: "call", strikeCents: 633_00n, entryPremiumCents: 55n },
  { side: "long", type: "call", strikeCents: 635_00n, entryPremiumCents: 28n },
];

test("net credit sums shorts minus longs", () => {
  assert.equal(netCreditCents(condor), 60n - 30n + 55n - 28n); // 57 cents
});

test("max loss = width - credit (defined risk)", () => {
  // Widest wing is $2 = 200 cents; credit 57 => max loss 143 cents per share.
  assert.equal(maxLossPerShareCents(condor), 200n - 57n);
});

test("settle inside the short strikes keeps the full credit", () => {
  const t = settleSpread(condor, 630_00n, { contracts: 1 });
  assert.equal(t.win, true);
  assert.equal(t.netCreditCents, 57n);
  assert.equal(t.pnlCents, 57n * 100n); // full credit on 1 contract = $57
});

test("settle beyond a long wing realizes the capped max loss", () => {
  const t = settleSpread(condor, 640_00n, { contracts: 1 });
  assert.equal(t.win, false);
  // Call side fully breached: short 633c worth 700, long 635c worth 500 => -200 intrinsic.
  // pnl/share = credit 57 - 200 = -143 => -$143, equals defined max loss.
  assert.equal(t.pnlCents, -143n * 100n);
  assert.equal(t.maxLossCents, 143n * 100n);
});

test("intrinsic value is one-sided per option type", () => {
  assert.equal(intrinsicCents("call", 633_00n, 640_00n), 700n);
  assert.equal(intrinsicCents("call", 633_00n, 630_00n), 0n);
  assert.equal(intrinsicCents("put", 627_00n, 620_00n), 700n);
  assert.equal(intrinsicCents("put", 627_00n, 630_00n), 0n);
});

test("a put credit spread (2 legs) settles correctly at expiry", () => {
  const putSpread: SpreadLeg[] = [
    { side: "short", type: "put", strikeCents: 627_00n, entryPremiumCents: 80n },
    { side: "long", type: "put", strikeCents: 625_00n, entryPremiumCents: 40n },
  ];
  // Settle at 626 => short put ITM by 100, long put worthless => -100 + credit 40 = -60.
  const t = settleSpread(putSpread, 626_00n, { contracts: 2 });
  assert.equal(t.netCreditCents, 40n);
  assert.equal(t.pnlCents, -60n * 100n * 2n); // -$120 across 2 contracts
  assert.equal(t.maxLossCents, (200n - 40n) * 100n * 2n); // capped at width-credit
});
