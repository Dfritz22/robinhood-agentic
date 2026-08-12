/**
 * Defined-risk credit-spread P&L core (theta-positive structures: put/call
 * credit spreads and iron condors on SPY).
 *
 * The thesis: BUYING premium fought theta and needed a directional edge we could
 * not find. SELLING a defined-risk spread flips theta in our favor and needs NO
 * directional prediction — you win if price stays inside the short strikes. This
 * module is the deterministic settlement math; the runner feeds it REAL entry
 * premiums and a REAL underlying settlement price. No orders, no model prices.
 *
 * A leg: side "short" (premium received) or "long" (premium paid), type call/put,
 * a strike, and the REAL entry premium — all in integer cents (per share).
 * At expiry each option is worth its intrinsic value; P&L per share is:
 *   Σ short premium − Σ long premium − Σ short intrinsic + Σ long intrinsic.
 * The long wings cap the loss by construction, so max loss = width − net credit.
 */

import { bigMax } from "../core/money.js";

const MULT = 100n; // shares per contract

export interface SpreadLeg {
  side: "short" | "long";
  type: "call" | "put";
  strikeCents: bigint;
  entryPremiumCents: bigint; // real per-share premium at entry
}

export interface SpreadTrade {
  label: string;
  entryT: number;
  expiration: string;
  settleCents: bigint; // underlying settlement price
  contracts: number;
  netCreditCents: bigint; // per share (positive = credit received)
  pnlCents: bigint; // realized P&L for the whole position
  maxLossCents: bigint; // defined risk for the whole position (positive number)
  win: boolean;
}

/** Intrinsic value per share at expiry for one option. */
export function intrinsicCents(type: "call" | "put", strikeCents: bigint, settleCents: bigint): bigint {
  return type === "call" ? bigMax(settleCents - strikeCents, 0n) : bigMax(strikeCents - settleCents, 0n);
}

/** Net credit per share (short premiums received minus long premiums paid). */
export function netCreditCents(legs: SpreadLeg[]): bigint {
  let credit = 0n;
  for (const leg of legs) {
    credit += leg.side === "short" ? leg.entryPremiumCents : -leg.entryPremiumCents;
  }
  return credit;
}

/**
 * Worst-case defined risk per share: evaluate the spread's expiry P&L at every
 * strike (payoff is piecewise-linear, so the min sits at a strike) and take the
 * largest loss. Works for verticals and iron condors alike.
 */
export function maxLossPerShareCents(legs: SpreadLeg[]): bigint {
  const credit = netCreditCents(legs);
  const strikes = [0n, ...legs.map((l) => l.strikeCents)];
  let worst = credit; // at settle far from strikes the shorts/longs offset
  for (const s of strikes) {
    let intrinsicNet = 0n;
    for (const leg of legs) {
      const iv = intrinsicCents(leg.type, leg.strikeCents, s);
      intrinsicNet += leg.side === "short" ? -iv : iv;
    }
    const pnl = credit + intrinsicNet;
    if (pnl < worst) worst = pnl;
  }
  // Also probe far above the top strike (unbounded-call side is capped by wings).
  const hi = strikes.reduce((m, s) => (s > m ? s : m), 0n) + 100_00n;
  let ivNet = 0n;
  for (const leg of legs) {
    const iv = intrinsicCents(leg.type, leg.strikeCents, hi);
    ivNet += leg.side === "short" ? -iv : iv;
  }
  const pnlHi = credit + ivNet;
  if (pnlHi < worst) worst = pnlHi;
  return worst < 0n ? -worst : 0n;
}

/** Settle a defined-risk spread against a real underlying price at expiry. */
export function settleSpread(
  legs: SpreadLeg[],
  settleCents: bigint,
  opts: { label?: string; entryT?: number; expiration?: string; contracts?: number } = {},
): SpreadTrade {
  const contracts = opts.contracts ?? 1;
  const credit = netCreditCents(legs);
  let intrinsicNet = 0n;
  for (const leg of legs) {
    const iv = intrinsicCents(leg.type, leg.strikeCents, settleCents);
    intrinsicNet += leg.side === "short" ? -iv : iv;
  }
  const perShare = credit + intrinsicNet;
  const q = BigInt(contracts);
  return {
    label: opts.label ?? "",
    entryT: opts.entryT ?? 0,
    expiration: opts.expiration ?? "",
    settleCents,
    contracts,
    netCreditCents: credit,
    pnlCents: perShare * MULT * q,
    maxLossCents: maxLossPerShareCents(legs) * MULT * q,
    win: perShare > 0n,
  };
}
