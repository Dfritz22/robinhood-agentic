/**
 * Operational safety controls (docs/DESIGN.md §3.4): the manual kill-switch and
 * the drawdown pause. Both are state transitions that the risk engine's
 * run-state check then enforces (PAUSED/HALTED reject new intents), and both
 * are journaled so the audit trail explains every stop.
 *
 * These are protective mechanisms, not strategy. They only ever tighten
 * (RUNNING -> PAUSED -> HALTED); they never resume the agent — exiting PAUSED
 * requires an explicit operator action, and HALTED is terminal for the run.
 */

import type { BrokerClient } from "../mcp/brokerClient.js";
import type { RiskLimits } from "../config/riskConfig.js";
import type { AgentState } from "../state/agentState.js";
import type { Journal } from "../journal/journal.js";

/** Order states that are still "working" and therefore cancellable. */
const WORKING_ORDER_STATES = new Set([
  "queued",
  "unconfirmed",
  "confirmed",
  "pending",
  "partially_filled",
  "partial",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

interface WorkingOrder {
  orderId: string;
  state: string;
}

/** Defensive parse of a get_equity_orders payload into working orders. */
export function parseWorkingOrders(data: unknown): WorkingOrder[] {
  const rec = asRecord(data);
  const list = Array.isArray(data)
    ? data
    : Array.isArray(rec?.orders)
      ? (rec!.orders as unknown[])
      : Array.isArray(rec?.results)
        ? (rec!.results as unknown[])
        : [];

  const out: WorkingOrder[] = [];
  for (const item of list) {
    const o = asRecord(item);
    if (!o) continue;
    const idRaw = o.id ?? o.order_id ?? o.ref_id;
    const stateRaw = o.state ?? o.status;
    if (typeof idRaw !== "string" || idRaw.length === 0) continue;
    const state = typeof stateRaw === "string" ? stateRaw.toLowerCase() : "";
    if (WORKING_ORDER_STATES.has(state)) out.push({ orderId: idRaw, state });
  }
  return out;
}

export interface KillSwitchParams {
  state: AgentState;
  broker: BrokerClient;
  accountNumber: string;
  now: number;
  journal?: Journal;
}

export interface KillSwitchReport {
  halted: boolean;
  cancelled: string[];
  failed: string[];
}

/**
 * Manual kill-switch: transition to HALTED, cancel all working orders, and
 * block further execution. Cancellation failures are reported but do not stop
 * the halt — the state transition is the primary guarantee.
 */
export async function killSwitch(params: KillSwitchParams): Promise<KillSwitchReport> {
  const { state, broker, accountNumber, now, journal } = params;

  const from = state.runState;
  if (from !== "HALTED") {
    state.setRunState("HALTED");
    journal?.append({ type: "run_state_changed", ts: now, data: { from, to: "HALTED" } });
  }

  const cancelled: string[] = [];
  const failed: string[] = [];

  const listed = await broker.getEquityOrders({ accountNumber });
  if (!listed.isError) {
    for (const order of parseWorkingOrders(listed.data)) {
      try {
        const result = await broker.cancelEquityOrder(accountNumber, order.orderId);
        (result.isError ? failed : cancelled).push(order.orderId);
      } catch {
        failed.push(order.orderId);
      }
    }
  }

  return { halted: true, cancelled, failed };
}

export interface DrawdownParams {
  state: AgentState;
  limits: RiskLimits;
  now: number;
  journal?: Journal;
}

/**
 * Enforce the drawdown pause: if (HWM - equity)/HWM >= max_drawdown_pct while
 * RUNNING, transition to PAUSED (journaled). Returns true if a pause was
 * triggered. Exiting PAUSED requires an explicit operator action.
 */
export function enforceDrawdownPause(params: DrawdownParams): boolean {
  const { state, limits, now, journal } = params;
  if (state.runState !== "RUNNING") return false;

  const hwm = state.highWaterMarkCents();
  if (hwm <= 0n) return false;

  const equity = state.virtualEquityCents();
  const drawdownBps = ((hwm - equity) * 10000n) / hwm;
  if (drawdownBps < limits.maxDrawdownPctBps) return false;

  state.setRunState("PAUSED");
  journal?.append({ type: "run_state_changed", ts: now, data: { from: "RUNNING", to: "PAUSED" } });
  return true;
}
