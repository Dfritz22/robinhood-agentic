/**
 * Startup broker reconciliation (docs/DESIGN.md §2.4).
 *
 * After state is rebuilt from the journal, it MUST be checked against the
 * broker's actual holdings. On ANY discrepancy the agent enters a SAFE PAUSE
 * (new opening orders blocked by the risk engine's run-state check) rather than
 * silently "correcting" its own books — a mismatch means our picture of the
 * world is wrong, and trading on a wrong picture is the failure mode this whole
 * project exists to prevent.
 *
 * Discrepancies that trigger a pause:
 *  - a symbol we believe we hold that the broker does not report (missing), or
 *  - a symbol the broker holds that we are not tracking (untracked), or
 *  - a broker holding we cannot get a trusted quote for (unvaluable = data we
 *    can't trust, per the §3 data-loss pause).
 *
 * Broker share quantities and our internal notional cost-basis are NOT the same
 * quantity, so this reconciles the SET of holdings (sound) and enriches the
 * report with quote-based market values (informational), never asserting a
 * false equality between cost basis and market value.
 */

import { parseMoneyToCents, formatCents, sharesValueCents } from "../core/money.js";
import type { BrokerClient } from "../mcp/brokerClient.js";
import type { AgentState } from "../state/agentState.js";
import type { QuoteProvider } from "../ingestion/quoteProvider.js";
import type { Journal } from "../journal/journal.js";

export interface BrokerPosition {
  symbol: string;
  /** Share quantity as a decimal string (may be fractional). */
  quantity: string;
}

export interface ReconciliationReport {
  ok: boolean;
  brokerPositions: BrokerPosition[];
  /** Held by us, absent at broker. */
  missingAtBroker: string[];
  /** Held at broker, not tracked by us. */
  untrackedFromBroker: string[];
  /** Broker holdings with no trusted quote (cannot value). */
  unvaluable: string[];
  /** Quote-based market value per valued broker symbol, in "D.DD" strings. */
  marketValue: Record<string, string>;
  paused: boolean;
}

export interface ReconcileParams {
  state: AgentState;
  broker: BrokerClient;
  quotes: QuoteProvider;
  accountNumber: string;
  now: number;
  journal?: Journal;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

const NONZERO_QTY_RE = /^-?\d+(\.\d+)?$/;

/** Defensive parse of a get_equity_positions payload into nonzero holdings. */
export function parseEquityPositions(data: unknown): BrokerPosition[] {
  const rec = asRecord(data);
  const list = Array.isArray(data)
    ? data
    : Array.isArray(rec?.positions)
      ? (rec!.positions as unknown[])
      : Array.isArray(rec?.results)
        ? (rec!.results as unknown[])
        : [];

  const out: BrokerPosition[] = [];
  for (const item of list) {
    const p = asRecord(item);
    if (!p) continue;
    const symbolRaw = p.symbol ?? p.instrument_symbol ?? p.ticker;
    const qtyRaw = p.quantity ?? p.shares ?? p.position;
    if (typeof symbolRaw !== "string" || symbolRaw.length === 0) continue;
    const quantity =
      typeof qtyRaw === "number" ? qtyRaw.toString() : typeof qtyRaw === "string" ? qtyRaw.trim() : "";
    if (!NONZERO_QTY_RE.test(quantity) || Number(quantity) === 0) continue;
    out.push({ symbol: symbolRaw.toUpperCase(), quantity });
  }
  return out;
}

/**
 * Reconcile internal state against broker holdings. Returns a report and, on
 * any discrepancy, transitions the agent to PAUSED (journaled if a journal is
 * supplied). Never mutates positions.
 */
export async function reconcilePositions(params: ReconcileParams): Promise<ReconciliationReport> {
  const { state, broker, quotes, accountNumber, now, journal } = params;

  const result = await broker.getEquityPositions(accountNumber);
  if (result.isError) {
    return pause(state, journal, now, {
      ok: false,
      brokerPositions: [],
      missingAtBroker: [],
      untrackedFromBroker: [],
      unvaluable: [],
      marketValue: {},
      paused: false,
    });
  }

  const brokerPositions = parseEquityPositions(result.data);
  const brokerSymbols = new Set(brokerPositions.map((p) => p.symbol));
  const expected = new Set(state.heldSymbols());

  const missingAtBroker = [...expected].filter((s) => !brokerSymbols.has(s));
  const untrackedFromBroker = [...brokerSymbols].filter((s) => !expected.has(s));

  const unvaluable: string[] = [];
  const marketValue: Record<string, string> = {};
  for (const position of brokerPositions) {
    const snap = await quotes.getSnapshot(position.symbol, now);
    if (!snap) {
      unvaluable.push(position.symbol);
      continue;
    }
    marketValue[position.symbol] = formatCents(
      sharesValueCents(position.quantity, parseMoneyToCents(snap.last)),
    );
  }

  const ok =
    missingAtBroker.length === 0 &&
    untrackedFromBroker.length === 0 &&
    unvaluable.length === 0;

  const report: ReconciliationReport = {
    ok,
    brokerPositions,
    missingAtBroker,
    untrackedFromBroker,
    unvaluable,
    marketValue,
    paused: false,
  };

  return ok ? report : pause(state, journal, now, report);
}

/** Enter a safe pause (unless already paused/halted) and record it. */
function pause(
  state: AgentState,
  journal: Journal | undefined,
  now: number,
  report: ReconciliationReport,
): ReconciliationReport {
  const from = state.runState;
  if (from === "RUNNING") {
    state.setRunState("PAUSED");
    journal?.append({
      type: "run_state_changed",
      ts: now,
      data: { from, to: "PAUSED" },
    });
  }
  return { ...report, paused: true };
}
