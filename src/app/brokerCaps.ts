/**
 * Broker-cap verification (docs/DESIGN.md §3.1: Dual-Enforced Hard Caps).
 *
 * Every hard cap is meant to be enforced twice: once in the agent's risk module
 * and once in Robinhood's own agentic-trading settings. For that guarantee to
 * hold, the broker-side ceiling MUST be at least as tight as the agent's — a bug
 * in the agent then still cannot exceed the broker's limit. At startup we try to
 * read the broker's caps from `get_accounts` and confirm `agent caps <= broker
 * caps`, refusing `autonomous` mode when they can't be confirmed.
 *
 * The exact field names Robinhood exposes for agentic caps are not fixed, so the
 * parser is deliberately defensive: it scans the agentic account (and a few
 * plausible nested containers) for any recognizable per-order / daily notional
 * ceiling. If none is found the caps are simply "not discoverable" — an honest
 * unknown, never a fabricated ceiling.
 */

import { parseMoneyToCents, formatCents } from "../core/money.js";
import type { Mode, RiskLimits } from "../config/riskConfig.js";

/** Broker-side notional ceilings, when discoverable. */
export interface BrokerCaps {
  maxOrderNotionalCents?: bigint;
  maxDailyNotionalCents?: bigint;
}

export interface BrokerCapReport {
  /** At least one broker cap field was found in the account payload. */
  discoverable: boolean;
  brokerCaps: BrokerCaps;
  /** Human-readable descriptions of every agent-cap > broker-cap breach. */
  violations: string[];
  /** No violations (an unverifiable payload is `ok` but not `discoverable`). */
  ok: boolean;
}

const ORDER_CAP_KEYS = [
  "max_order_notional",
  "max_order_amount",
  "max_notional_per_order",
  "per_order_notional",
  "per_order_limit",
  "agentic_max_order_notional",
  "order_notional_limit",
];

const DAILY_CAP_KEYS = [
  "max_daily_notional",
  "max_daily_amount",
  "daily_notional_limit",
  "daily_limit",
  "agentic_max_daily_notional",
];

/** Nested objects that may hold the caps rather than the account root. */
const CONTAINER_KEYS = ["limits", "agentic", "agentic_trading", "trading_limits", "agentic_limits", "settings"];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function isAgentic(account: Record<string, unknown>): boolean {
  return account.agentic_allowed === true || account.agenticAllowed === true;
}

/** Locate the single agentic account record, if unambiguously present. */
function agenticAccountRecord(data: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(data);
  const list = Array.isArray(data)
    ? data
    : Array.isArray(rec?.accounts)
      ? (rec!.accounts as unknown[])
      : Array.isArray(rec?.results)
        ? (rec!.results as unknown[])
        : Array.isArray(rec?.data)
          ? (rec!.data as unknown[])
          : [];

  const agentic: Record<string, unknown>[] = [];
  for (const item of list) {
    const account = asRecord(item);
    if (account && isAgentic(account)) agentic.push(account);
  }
  return agentic.length === 1 ? agentic[0] : undefined;
}

/** Parse a money value (string or number) to cents, or undefined if unusable. */
function moneyOrUndefined(value: unknown): bigint | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  try {
    const cents = parseMoneyToCents(value);
    return cents > 0n ? cents : undefined;
  } catch {
    return undefined;
  }
}

/** First recognizable money value across `keys`, searching root then containers. */
function findMoney(account: Record<string, unknown>, keys: string[]): bigint | undefined {
  for (const key of keys) {
    const found = moneyOrUndefined(account[key]);
    if (found !== undefined) return found;
  }
  for (const containerKey of CONTAINER_KEYS) {
    const container = asRecord(account[containerKey]);
    if (!container) continue;
    for (const key of keys) {
      const found = moneyOrUndefined(container[key]);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** Extract broker notional caps from a `get_accounts` payload (best-effort). */
export function parseBrokerCaps(data: unknown): BrokerCaps {
  const account = agenticAccountRecord(data);
  if (!account) return {};
  const caps: BrokerCaps = {};
  const order = findMoney(account, ORDER_CAP_KEYS);
  const daily = findMoney(account, DAILY_CAP_KEYS);
  if (order !== undefined) caps.maxOrderNotionalCents = order;
  if (daily !== undefined) caps.maxDailyNotionalCents = daily;
  return caps;
}

/** Verify agent caps do not exceed the broker's, from a `get_accounts` payload. */
export function verifyBrokerCaps(data: unknown, limits: RiskLimits): BrokerCapReport {
  const brokerCaps = parseBrokerCaps(data);
  const violations: string[] = [];

  if (
    brokerCaps.maxOrderNotionalCents !== undefined &&
    limits.maxOrderNotionalCents > brokerCaps.maxOrderNotionalCents
  ) {
    violations.push(
      `agent max_order_notional $${formatCents(limits.maxOrderNotionalCents)} exceeds broker $${formatCents(brokerCaps.maxOrderNotionalCents)}`,
    );
  }
  if (
    brokerCaps.maxDailyNotionalCents !== undefined &&
    limits.maxDailyNotionalCents > brokerCaps.maxDailyNotionalCents
  ) {
    violations.push(
      `agent max_daily_notional $${formatCents(limits.maxDailyNotionalCents)} exceeds broker $${formatCents(brokerCaps.maxDailyNotionalCents)}`,
    );
  }

  const discoverable =
    brokerCaps.maxOrderNotionalCents !== undefined || brokerCaps.maxDailyNotionalCents !== undefined;
  return { discoverable, brokerCaps, violations, ok: violations.length === 0 };
}

/**
 * Gate startup on the cap report. Only `autonomous` mode is refused (§3.1):
 * paper and manual always have a human or a simulator in the loop. A confirmed
 * breach always refuses; an unverifiable payload refuses too, unless the
 * operator explicitly accepts responsibility via `allowUnverified`.
 */
export function assertBrokerCapsAllowed(
  report: BrokerCapReport,
  mode: Mode,
  allowUnverified: boolean,
): void {
  if (mode !== "autonomous") return;
  if (!report.ok) {
    throw new Error(
      `refusing autonomous mode: broker cap verification failed — ${report.violations.join("; ")}`,
    );
  }
  if (!report.discoverable && !allowUnverified) {
    throw new Error(
      "refusing autonomous mode: broker agentic caps are not queryable via MCP — set them at least as tight as the agent's in the Robinhood app, then pass allowUnverifiedBrokerCaps to proceed",
    );
  }
}
