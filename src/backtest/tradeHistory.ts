/**
 * Reconstruct realized option round-trip trades from real get_option_orders
 * history, so we can measure the ACTUAL win rate, R distribution, and loss
 * profile instead of guessing.
 *
 * Order shape (real): { chain_symbol, state, direction(credit|debit), quantity,
 *   price(per-share premium string), processed_premium, created_at,
 *   opening_strategy, closing_strategy, placed_agent, legs:[ { option_id, side,
 *   position_effect(open|close), strike_price, option_type, expiration_date,
 *   executions:[ { price, quantity, timestamp } ] } ] }.
 *
 * Approach: flatten every leg execution into a cash-flow event keyed by
 * option_id, then FIFO-match opens against closes to form round trips. A long
 * option (open+buy) profits when the close price exceeds the open; a short
 * option (open+sell) profits when it falls. Unmatched opens whose expiration has
 * passed are booked as expired-worthless (exit 0) — the honest treatment of "held
 * a loser to zero", which is exactly the failure mode we want to measure.
 * Read-only: this module fetches and analyzes, it never places orders.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { parseMoneyToCents } from "../core/money.js";

const MULT = 100n; // shares per option contract

export interface LegExecution {
  optionId: string;
  optionType: string;
  strike: string;
  expiration: string; // YYYY-MM-DD
  effect: "open" | "close";
  side: "buy" | "sell";
  qty: number;
  priceCents: bigint;
  t: number; // execution epoch ms
}

export interface RealTrade {
  optionId: string;
  optionType: string;
  strike: string;
  expiration: string;
  direction: "long" | "short";
  qty: number;
  entryPriceCents: bigint;
  exitPriceCents: bigint;
  entryT: number;
  exitT: number;
  holdMs: number;
  pnlCents: bigint;
  expiredWorthless: boolean;
}

function unwrap(payload: unknown): unknown {
  const p = payload as Record<string, unknown> | null;
  if (p && typeof p === "object" && !Array.isArray(p) && "data" in p && "guide" in p) return p.data;
  return payload;
}

function pickArray(obj: unknown, ...keys: string[]): Record<string, unknown>[] {
  const rec = obj as Record<string, unknown> | null;
  for (const k of keys) {
    const v = rec?.[k];
    if (Array.isArray(v)) return v as Record<string, unknown>[];
  }
  return [];
}

function nextCursor(rec: Record<string, unknown> | null): string | undefined {
  const next = rec?.next;
  if (typeof next !== "string") return undefined;
  try {
    return new URL(next).searchParams.get("cursor") ?? undefined;
  } catch {
    return undefined;
  }
}

/** Paginate get_option_orders for one account, collecting every order record. */
export async function fetchAllOptionOrders(
  client: Client,
  accountNumber: string,
  state = "filled",
  maxPages = 100,
): Promise<Record<string, unknown>[]> {
  const all: Record<string, unknown>[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const args: Record<string, unknown> = { account_number: accountNumber, state };
    if (cursor) args.cursor = cursor;
    const res = (await client.callTool({ name: "get_option_orders", arguments: args })) as {
      structuredContent?: unknown;
      content?: Array<{ type: string; text?: string }>;
    };
    let data: unknown = res.structuredContent;
    if (data === undefined) {
      const text = res.content?.find((c) => c.type === "text")?.text;
      data = text ? JSON.parse(text) : null;
    }
    const rec = unwrap(data) as Record<string, unknown>;
    const orders = pickArray(rec, "orders", "results");
    if (orders.length === 0) break;
    all.push(...orders);
    cursor = nextCursor(rec);
    if (!cursor) break;
  }
  return all;
}

/** Flatten order records into per-leg executions (one per execution row). */
export function parseLegExecutions(orders: Record<string, unknown>[], chainSymbol = "SPY"): LegExecution[] {
  const out: LegExecution[] = [];
  for (const o of orders) {
    if (chainSymbol && o.chain_symbol !== chainSymbol) continue;
    if (o.state !== "filled") continue;
    const legs = Array.isArray(o.legs) ? (o.legs as Record<string, unknown>[]) : [];
    for (const leg of legs) {
      const effect = leg.position_effect === "open" ? "open" : leg.position_effect === "close" ? "close" : undefined;
      const side = leg.side === "buy" ? "buy" : leg.side === "sell" ? "sell" : undefined;
      if (!effect || !side) continue;
      const execs = Array.isArray(leg.executions) ? (leg.executions as Record<string, unknown>[]) : [];
      for (const ex of execs) {
        const t = Date.parse(String(ex.timestamp));
        const qty = Number(ex.quantity);
        if (Number.isNaN(t) || !Number.isFinite(qty) || qty <= 0) continue;
        out.push({
          optionId: String(leg.option_id),
          optionType: String(leg.option_type ?? ""),
          strike: String(leg.strike_price ?? ""),
          expiration: String(leg.expiration_date ?? ""),
          effect,
          side,
          qty,
          priceCents: parseMoneyToCents(String(ex.price)),
          t,
        });
      }
    }
  }
  return out;
}

interface OpenLot {
  qty: number;
  priceCents: bigint;
  t: number;
  direction: "long" | "short";
}

/** FIFO-match opens against closes per option_id to build realized round trips. */
export function reconstructTrades(execs: LegExecution[], nowMs = Date.now()): RealTrade[] {
  const byOption = new Map<string, LegExecution[]>();
  for (const e of execs) {
    const arr = byOption.get(e.optionId) ?? [];
    arr.push(e);
    byOption.set(e.optionId, arr);
  }

  const trades: RealTrade[] = [];
  for (const [optionId, list] of byOption) {
    list.sort((a, b) => a.t - b.t);
    const lots: OpenLot[] = [];
    let meta: LegExecution | undefined = list[0];
    for (const e of list) {
      if (e.effect === "open") {
        lots.push({ qty: e.qty, priceCents: e.priceCents, t: e.t, direction: e.side === "buy" ? "long" : "short" });
        meta = e;
        continue;
      }
      // close: consume open lots FIFO
      let remaining = e.qty;
      while (remaining > 0 && lots.length > 0) {
        const lot = lots[0]!;
        const q = Math.min(remaining, lot.qty);
        trades.push(makeTrade(optionId, e, lot, q, false));
        lot.qty -= q;
        remaining -= q;
        if (lot.qty <= 1e-9) lots.shift();
      }
    }
    // Unmatched opens: expired-worthless if past expiration, else still open (skip).
    const expMs = meta ? Date.parse(`${meta.expiration}T20:00:00Z`) : NaN;
    if (!Number.isNaN(expMs) && expMs < nowMs) {
      for (const lot of lots) {
        if (lot.qty <= 1e-9) continue;
        const zeroExit: LegExecution = {
          optionId,
          optionType: meta!.optionType,
          strike: meta!.strike,
          expiration: meta!.expiration,
          effect: "close",
          side: lot.direction === "long" ? "sell" : "buy",
          qty: lot.qty,
          priceCents: 0n,
          t: expMs,
        };
        trades.push(makeTrade(optionId, zeroExit, lot, lot.qty, true));
      }
    }
  }
  trades.sort((a, b) => a.entryT - b.entryT);
  return trades;
}

function makeTrade(optionId: string, close: LegExecution, lot: OpenLot, qty: number, expired: boolean): RealTrade {
  const q = BigInt(Math.round(qty));
  const perShare = lot.direction === "long" ? close.priceCents - lot.priceCents : lot.priceCents - close.priceCents;
  return {
    optionId,
    optionType: close.optionType,
    strike: close.strike,
    expiration: close.expiration,
    direction: lot.direction,
    qty,
    entryPriceCents: lot.priceCents,
    exitPriceCents: close.priceCents,
    entryT: lot.t,
    exitT: close.t,
    holdMs: close.t - lot.t,
    pnlCents: perShare * MULT * q,
    expiredWorthless: expired,
  };
}
