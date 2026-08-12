/**
 * Deterministic money math for the risk engine.
 *
 * All monetary values are integer cents (bigint); all fractions/percentages are
 * integer basis points (bigint, 1 bps = 0.01%). No IEEE floats ever touch the
 * sizing path, so `(equity, fraction, config) -> size` is bit-for-bit
 * reproducible (docs/DESIGN.md: Determinism, "All money math uses Decimal /
 * integer cents").
 */

const MONEY_RE = /^\d+(\.\d+)?$/;

/** Parse a non-negative decimal money string/number into integer cents. */
export function parseMoneyToCents(value: string | number): bigint {
  const str = typeof value === "number" ? value.toString() : value.trim();
  if (!MONEY_RE.test(str)) {
    throw new Error(`invalid money value: "${str}"`);
  }
  const [intPart = "0", fracRaw = ""] = str.split(".");
  // Keep 3 fractional digits so we can round the cents half-up.
  const frac = (fracRaw + "000").slice(0, 3);
  let cents = BigInt(intPart) * 100n + BigInt(frac.slice(0, 2));
  if (Number(frac[2]) >= 5) cents += 1n;
  return cents;
}

/** Format integer cents back into a "D.DD" decimal string. */
export function formatCents(cents: bigint): string {
  if (cents < 0n) throw new Error("formatCents expects a non-negative value");
  const s = cents.toString().padStart(3, "0");
  return `${s.slice(0, -2)}.${s.slice(-2)}`;
}

/** Convert a fractional value (e.g. 0.01 or "0.01") into integer basis points. */
export function fractionToBps(value: string | number): bigint {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`invalid fraction: "${value}"`);
  }
  return BigInt(Math.round(n * 10000));
}

/** floor(amountCents * bps / 10000) — conservative (rounds size down). */
export function applyBps(amountCents: bigint, bps: bigint): bigint {
  return (amountCents * bps) / 10000n;
}

/** shares (decimal string) × price (cents) => value in cents, floored. */
export function sharesValueCents(quantity: string, priceCents: bigint): bigint {
  const [intPart = "0", fracRaw = ""] = quantity.replace(/^-/, "").split(".");
  const micro = (fracRaw + "000000").slice(0, 6); // 6dp fixed-point shares
  const sharesMicro = BigInt(intPart) * 1_000_000n + BigInt(micro);
  return (sharesMicro * priceCents) / 1_000_000n;
}

/** Parse a non-negative decimal share quantity into micro-shares (1e6). */
export function parseSharesToMicro(quantity: string | number): bigint {
  const str = typeof quantity === "number" ? quantity.toString() : quantity.trim();
  if (!MONEY_RE.test(str)) {
    throw new Error(`invalid share quantity: "${str}"`);
  }
  const [intPart = "0", fracRaw = ""] = str.split(".");
  const micro = (fracRaw + "000000").slice(0, 6); // 6dp fixed-point shares
  return BigInt(intPart) * 1_000_000n + BigInt(micro);
}

/** min/max for bigint. */
export const bigMin = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export const bigMax = (a: bigint, b: bigint): bigint => (a > b ? a : b);
