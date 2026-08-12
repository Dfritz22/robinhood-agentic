/**
 * Fill-event parsing (docs/DESIGN.md §2.4, §4.5).
 *
 * When the broker's place/order response actually reports an execution, we want
 * to book the REAL filled quantity and average price rather than assuming the
 * order cleared at the last snapshot price. This module extracts that fill from
 * an equity order payload (a `place_equity_order` response or a
 * `get_equity_orders` entry), defensively across the field names Robinhood may
 * use, and returns `undefined` when no genuine execution is present yet (e.g. a
 * simulated paper fill or an order still `confirmed`/`unconfirmed`). The caller
 * then falls back to the assumed-price path — never fabricating an execution.
 */

import { parseMoneyToCents, parseSharesToMicro } from "../core/money.js";

export interface ParsedFill {
  /** Executed shares, in micro-shares (1e6). */
  filledQtyMicro: bigint;
  /** Average execution price, in integer cents. */
  priceCents: bigint;
  /** Executed value (filledQty × avgPrice), in integer cents. */
  notionalCents: bigint;
  /** Broker-reported order state, when present (e.g. "filled"). */
  state?: string;
}

const QTY_KEYS = ["cumulative_quantity", "filled_quantity", "processed_quantity", "executed_quantity"];
const AVG_PRICE_KEYS = ["average_price", "average_fill_price", "average_execution_price", "executed_price"];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function moneyOrUndefined(value: unknown): bigint | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  try {
    return parseMoneyToCents(value);
  } catch {
    return undefined;
  }
}

function sharesOrUndefined(value: unknown): bigint | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  try {
    return parseSharesToMicro(value);
  } catch {
    return undefined;
  }
}

/** Locate the single order record within a place/get_equity_orders payload. */
export function findOrderRecord(data: unknown): Record<string, unknown> | undefined {
  return orderRecord(data);
}

function orderRecord(data: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(data)) return asRecord(data[0]);
  const rec = asRecord(data);
  if (!rec) return undefined;
  const nested = asRecord(rec.order);
  if (nested) return nested;
  const list = Array.isArray(rec.orders)
    ? rec.orders
    : Array.isArray(rec.results)
      ? rec.results
      : undefined;
  if (list) return asRecord(list[0]);
  return rec; // bare order object
}

/** Quantity-weighted average across an `executions` array, if present. */
function fromExecutions(order: Record<string, unknown>): ParsedFill | undefined {
  const execs = order.executions;
  if (!Array.isArray(execs) || execs.length === 0) return undefined;
  let qtyMicro = 0n;
  // Σ(micro-shares × cents); divide once at the end so per-row truncation can't
  // amplify into a wrong price for tiny fractional-share fills.
  let weighted = 0n;
  for (const entry of execs) {
    const exec = asRecord(entry);
    if (!exec) continue;
    const q = sharesOrUndefined(exec.quantity ?? exec.shares);
    const p = moneyOrUndefined(exec.price ?? exec.execution_price);
    if (q === undefined || p === undefined || q <= 0n) continue;
    qtyMicro += q;
    weighted += q * p;
  }
  if (qtyMicro <= 0n) return undefined;
  const priceCents = weighted / qtyMicro; // micro-shares × cents / micro-shares = cents
  const notionalCents = weighted / 1_000_000n; // micro-shares × cents / 1e6 = cents
  return { filledQtyMicro: qtyMicro, priceCents, notionalCents };
}

/** Cumulative filled quantity + reported average price. */
function fromCumulative(order: Record<string, unknown>): ParsedFill | undefined {
  let qtyMicro: bigint | undefined;
  for (const key of QTY_KEYS) {
    qtyMicro = sharesOrUndefined(order[key]);
    if (qtyMicro !== undefined) break;
  }
  if (qtyMicro === undefined || qtyMicro <= 0n) return undefined;

  let priceCents: bigint | undefined;
  for (const key of AVG_PRICE_KEYS) {
    priceCents = moneyOrUndefined(order[key]);
    if (priceCents !== undefined) break;
  }
  if (priceCents === undefined) return undefined;

  const notionalCents = (qtyMicro * priceCents) / 1_000_000n;
  return { filledQtyMicro: qtyMicro, priceCents, notionalCents };
}

/** Filled share quantity (micro) from an execution breakdown or cumulative field — never the order-size estimate. */
function filledQtyMicro(order: Record<string, unknown>): bigint | undefined {
  const execs = order.executions;
  if (Array.isArray(execs) && execs.length > 0) {
    let q = 0n;
    for (const entry of execs) {
      const exec = asRecord(entry);
      if (!exec) continue;
      const qi = sharesOrUndefined(exec.quantity ?? exec.shares);
      if (qi !== undefined && qi > 0n) q += qi;
    }
    if (q > 0n) return q;
  }
  for (const key of QTY_KEYS) {
    const qi = sharesOrUndefined(order[key]);
    if (qi !== undefined && qi > 0n) return qi;
  }
  return undefined;
}

/**
 * For a fully-filled dollar-notional order, the authoritative cost basis is the
 * cash actually charged (`dollar_based_amount`), not shares × execution price:
 * fractional-share rounding makes those differ and the broker books the dollar
 * amount (this is the per-share figure the app shows). Gated on state "filled"
 * so a partial fill still uses real per-execution proceeds.
 */
function fromDollarBased(order: Record<string, unknown>): ParsedFill | undefined {
  if (String(order.state ?? "").toLowerCase() !== "filled") return undefined;
  const dba = asRecord(order.dollar_based_amount);
  const amount = dba ? moneyOrUndefined(dba.amount) : undefined;
  if (amount === undefined || amount <= 0n) return undefined;
  const qtyMicro = filledQtyMicro(order);
  if (qtyMicro === undefined || qtyMicro <= 0n) return undefined;
  const priceCents = (amount * 1_000_000n) / qtyMicro; // effective cost basis per share
  return { filledQtyMicro: qtyMicro, priceCents, notionalCents: amount };
}

/**
 * Extract the real execution from an equity order payload, or `undefined` when
 * no genuine fill is reported. For a filled dollar-notional order the cash
 * charged is authoritative; otherwise prefer a per-execution breakdown (most
 * exact), then fall back to cumulative quantity + average price.
 */
export function parseFillFromOrder(data: unknown): ParsedFill | undefined {
  const order = orderRecord(data);
  if (!order) return undefined;
  const fill = fromDollarBased(order) ?? fromExecutions(order) ?? fromCumulative(order);
  if (!fill) return undefined;
  const state = typeof order.state === "string" ? order.state : undefined;
  return state !== undefined ? { ...fill, state } : fill;
}
