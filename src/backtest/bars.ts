/**
 * OHLCV bar model + parser for the backtester, grounded in the real
 * get_equity_historicals shape: { results: [ { symbol, interval, bars: [
 *   { begins_at, open_price, high_price, low_price, close_price, volume, session }
 * ] } ] }. Prices are decimal strings; we carry them as integer cents (bigint)
 * to match the repo's money discipline — no floats touch price math.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseMoneyToCents } from "../core/money.js";

export interface Bar {
  /** Bar open time, epoch ms (from begins_at). */
  t: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
  volume: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** Parse a get_equity_historicals payload into typed bars for `symbol` (or the first series). */
export function parseHistoricals(data: unknown, symbol?: string): Bar[] {
  const rec = asRecord(data);
  const results = Array.isArray(rec?.results) ? (rec!.results as unknown[]) : [];
  const series = symbol
    ? results.map(asRecord).find((r) => r?.symbol === symbol.toUpperCase())
    : asRecord(results[0]);
  const rawBars = Array.isArray(series?.bars) ? (series!.bars as unknown[]) : [];

  const bars: Bar[] = [];
  for (const raw of rawBars) {
    const b = asRecord(raw);
    if (!b) continue;
    const t = Date.parse(String(b.begins_at));
    const open = b.open_price;
    const high = b.high_price;
    const low = b.low_price;
    const close = b.close_price;
    if (Number.isNaN(t) || typeof open !== "string" || typeof high !== "string" || typeof low !== "string" || typeof close !== "string") {
      continue; // skip malformed/interpolated-without-price rows (fail-closed)
    }
    bars.push({
      t,
      open: parseMoneyToCents(open),
      high: parseMoneyToCents(high),
      low: parseMoneyToCents(low),
      close: parseMoneyToCents(close),
      volume: typeof b.volume === "number" ? b.volume : Number(b.volume ?? 0),
    });
  }
  bars.sort((a, b) => a.t - b.t);
  return bars;
}

/** Persist the raw (envelope-unwrapped) historicals payload for reproducible offline runs. */
export function saveRawBars(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
}

/** Load a previously cached raw historicals payload, or undefined if absent. */
export function loadRawBars(path: string): unknown | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
