/**
 * Risk configuration: the user-defined limits that bound every order.
 *
 * The authored form (RawRiskConfig) uses human-friendly decimals; it is
 * validated and normalized once into RiskLimits, where money is integer cents
 * and every fraction is integer basis points so the risk engine stays in pure
 * bigint math. Invalid config aborts loading (fail-closed) — there is no
 * permissive default that silently weakens a control (docs/DESIGN.md §2.6).
 *
 * This file defines LIMITS ONLY. It contains no strategy and no signals.
 */

import { readFileSync } from "node:fs";
import { fractionToBps, parseMoneyToCents } from "../core/money.js";

export type Mode = "paper" | "manual" | "autonomous";

/** Config exactly as a user authors it (decimals, dollars). */
export interface RawRiskConfig {
  mode: Mode;
  account: { virtual_equity_start: number | string };
  risk: {
    max_order_notional: number | string;
    max_daily_notional: number | string;
    min_order_notional?: number | string;
    max_position_pct: number | string;
    max_drawdown_pct: number | string;
    base_risk_fraction: number | string;
    loss_scaling?: {
      enabled: boolean;
      reduction_per_loss: number | string;
      max_reduction: number | string;
    };
    stop_loss_pct?: number | string;
    /** Permit risk-reducing sells (closing/reducing a held position) while PAUSED. */
    allow_risk_reducing_when_paused?: boolean;
  };
  data: { max_quote_age_ms: number };
  execution: {
    symbol_allow_list: string[];
    trading_window?: { start: string; end: string; tz: string } | null;
  };
}

export interface TradingWindow {
  /** "HH:MM" local to `tz`. */
  start: string;
  end: string;
  /** IANA tz, e.g. "America/New_York". */
  tz: string;
}

/** Normalized, bigint-only limits the risk engine consumes. */
export interface RiskLimits {
  mode: Mode;
  virtualEquityStartCents: bigint;
  maxOrderNotionalCents: bigint;
  maxDailyNotionalCents: bigint;
  minOrderNotionalCents: bigint;
  maxPositionPctBps: bigint;
  maxDrawdownPctBps: bigint;
  baseRiskFractionBps: bigint;
  lossScaling: {
    enabled: boolean;
    reductionPerLossBps: bigint;
    maxReductionBps: bigint;
  };
  stopLossPctBps: bigint;
  /** When true, a risk-reducing sell is allowed to proceed while PAUSED (§3.4). */
  allowRiskReducingWhenPaused: boolean;
  maxQuoteAgeMs: number;
  /** Uppercased allow-list. Empty means "no symbol permitted" (fail-closed). */
  symbolAllowList: readonly string[];
  /** null disables the window check. */
  tradingWindow: TradingWindow | null;
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Reference defaults (illustrative, non-strategy) mirroring docs/DESIGN.md §2.6. */
export const DEFAULT_RAW_CONFIG: RawRiskConfig = {
  mode: "paper",
  account: { virtual_equity_start: "10000.00" },
  risk: {
    max_order_notional: "250.00",
    max_daily_notional: "1000.00",
    min_order_notional: "1.00",
    max_position_pct: 0.1,
    max_drawdown_pct: 0.15,
    base_risk_fraction: 0.01,
    loss_scaling: { enabled: true, reduction_per_loss: 0.25, max_reduction: 0.75 },
    stop_loss_pct: 0.05,
    allow_risk_reducing_when_paused: false,
  },
  data: { max_quote_age_ms: 2000 },
  execution: {
    symbol_allow_list: ["AAPL", "MSFT"],
    trading_window: { start: "09:35", end: "15:55", tz: "America/New_York" },
  },
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`invalid risk config: ${message}`);
}

/** Validate + normalize a raw config into bigint RiskLimits (fail-closed). */
export function normalizeRiskConfig(raw: RawRiskConfig): RiskLimits {
  assert(
    raw.mode === "paper" || raw.mode === "manual" || raw.mode === "autonomous",
    `mode must be paper|manual|autonomous, got "${raw.mode}"`,
  );

  const virtualEquityStartCents = parseMoneyToCents(raw.account.virtual_equity_start);
  const maxOrderNotionalCents = parseMoneyToCents(raw.risk.max_order_notional);
  const maxDailyNotionalCents = parseMoneyToCents(raw.risk.max_daily_notional);
  const minOrderNotionalCents = parseMoneyToCents(raw.risk.min_order_notional ?? "1.00");
  const maxPositionPctBps = fractionToBps(raw.risk.max_position_pct);
  const maxDrawdownPctBps = fractionToBps(raw.risk.max_drawdown_pct);
  const baseRiskFractionBps = fractionToBps(raw.risk.base_risk_fraction);

  assert(virtualEquityStartCents > 0n, "account.virtual_equity_start must be > 0");
  assert(maxOrderNotionalCents > 0n, "risk.max_order_notional must be > 0");
  assert(maxDailyNotionalCents > 0n, "risk.max_daily_notional must be > 0");
  assert(minOrderNotionalCents > 0n, "risk.min_order_notional must be > 0");
  assert(
    minOrderNotionalCents <= maxOrderNotionalCents,
    "min_order_notional must be <= max_order_notional",
  );
  assert(
    maxOrderNotionalCents <= maxDailyNotionalCents,
    "max_order_notional must be <= max_daily_notional",
  );
  assert(maxPositionPctBps > 0n && maxPositionPctBps <= 10000n, "max_position_pct must be in (0,1]");
  assert(maxDrawdownPctBps > 0n && maxDrawdownPctBps <= 10000n, "max_drawdown_pct must be in (0,1]");
  assert(
    baseRiskFractionBps > 0n && baseRiskFractionBps <= 10000n,
    "base_risk_fraction must be in (0,1]",
  );

  const ls = raw.risk.loss_scaling ?? {
    enabled: false,
    reduction_per_loss: 0,
    max_reduction: 0,
  };
  const reductionPerLossBps = fractionToBps(ls.reduction_per_loss);
  const maxReductionBps = fractionToBps(ls.max_reduction);
  assert(maxReductionBps <= 10000n, "loss_scaling.max_reduction must be <= 1");
  assert(reductionPerLossBps >= 0n, "loss_scaling.reduction_per_loss must be >= 0");

  const stopLossPctBps = fractionToBps(raw.risk.stop_loss_pct ?? 0);
  assert(stopLossPctBps >= 0n && stopLossPctBps <= 10000n, "stop_loss_pct must be in [0,1]");

  assert(
    Number.isInteger(raw.data.max_quote_age_ms) && raw.data.max_quote_age_ms > 0,
    "data.max_quote_age_ms must be a positive integer",
  );

  assert(Array.isArray(raw.execution.symbol_allow_list), "execution.symbol_allow_list must be an array");
  const symbolAllowList = raw.execution.symbol_allow_list.map((s) => s.trim().toUpperCase());

  let tradingWindow: TradingWindow | null = null;
  const tw = raw.execution.trading_window;
  if (tw) {
    assert(TIME_RE.test(tw.start), `trading_window.start must be HH:MM, got "${tw.start}"`);
    assert(TIME_RE.test(tw.end), `trading_window.end must be HH:MM, got "${tw.end}"`);
    assert(tw.start < tw.end, "trading_window.start must be before end");
    assert(typeof tw.tz === "string" && tw.tz.length > 0, "trading_window.tz is required");
    tradingWindow = { start: tw.start, end: tw.end, tz: tw.tz };
  }

  return {
    mode: raw.mode,
    virtualEquityStartCents,
    maxOrderNotionalCents,
    maxDailyNotionalCents,
    minOrderNotionalCents,
    maxPositionPctBps,
    maxDrawdownPctBps,
    baseRiskFractionBps,
    lossScaling: {
      enabled: ls.enabled === true,
      reductionPerLossBps,
      maxReductionBps,
    },
    stopLossPctBps,
    allowRiskReducingWhenPaused: raw.risk.allow_risk_reducing_when_paused === true,
    maxQuoteAgeMs: raw.data.max_quote_age_ms,
    symbolAllowList,
    tradingWindow,
  };
}

/** The normalized default limits. */
export function defaultRiskLimits(): RiskLimits {
  return normalizeRiskConfig(DEFAULT_RAW_CONFIG);
}

/** Load + validate a JSON risk config file, falling back to defaults. */
export function loadRiskConfig(path?: string): RiskLimits {
  if (!path) return defaultRiskLimits();
  const raw = JSON.parse(readFileSync(path, "utf8")) as RawRiskConfig;
  return normalizeRiskConfig(raw);
}
