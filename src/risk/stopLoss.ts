/**
 * Per-position stop-loss detection (docs/DESIGN.md §3.4).
 *
 * When an open position's unrealized loss breaches `stop_loss_pct`, the risk
 * layer emits a protective CLOSE/REDUCE Intent (a mechanical action, not a
 * strategy signal). The emitted Intent is a plain sell that flows back through
 * the normal risk validation + execution path — this module only DETECTS and
 * proposes; it never sizes, places, or bypasses a control.
 *
 * Unrealized loss is (cost basis - market value) / cost basis, where cost basis
 * is the agent's tracked notional for the symbol and market value is the
 * broker's share quantity valued at the current trusted quote. The tracked
 * notional is an approximation of average cost (partial sells reduce it at sale
 * price), which is acceptable for a protective trigger and documented as such.
 */

import type { Intent } from "../core/models.js";
import { parseMoneyToCents, sharesValueCents } from "../core/money.js";
import type { AgentState } from "../state/agentState.js";
import type { QuoteProvider } from "../ingestion/quoteProvider.js";
import type { BrokerPosition } from "../app/reconciliation.js";

export interface StopLossSignal {
  symbol: string;
  /** Unrealized loss in basis points (positive). */
  lossBps: bigint;
  costBasisCents: bigint;
  marketValueCents: bigint;
  /** The protective sell Intent to route through normal validation. */
  intent: Intent;
}

export interface DetectStopLossParams {
  state: AgentState;
  brokerPositions: BrokerPosition[];
  quotes: QuoteProvider;
  stopLossPctBps: bigint;
  now: number;
  /** correlationId prefix for emitted intents. Default "stoploss". */
  correlationIdPrefix?: string;
}

/**
 * Detect positions whose unrealized loss breaches the stop threshold and emit a
 * protective sell Intent for each. Returns [] when stop-loss is disabled
 * (stopLossPctBps === 0) or no position breaches.
 */
export async function detectStopLosses(params: DetectStopLossParams): Promise<StopLossSignal[]> {
  const { state, brokerPositions, quotes, stopLossPctBps, now } = params;
  if (stopLossPctBps <= 0n) return [];

  const prefix = params.correlationIdPrefix ?? "stoploss";
  const signals: StopLossSignal[] = [];

  for (const position of brokerPositions) {
    const symbol = position.symbol.toUpperCase();
    const costBasisCents = state.positionValueCents(symbol);
    if (costBasisCents <= 0n) continue; // no tracked basis => nothing to protect

    const snapshot = await quotes.getSnapshot(symbol, now);
    if (!snapshot) continue; // cannot value without a trusted quote

    const marketValueCents = sharesValueCents(position.quantity, parseMoneyToCents(snapshot.last));
    if (marketValueCents >= costBasisCents) continue; // not a loss

    const lossBps = ((costBasisCents - marketValueCents) * 10000n) / costBasisCents;
    if (lossBps < stopLossPctBps) continue;

    signals.push({
      symbol,
      lossBps,
      costBasisCents,
      marketValueCents,
      intent: {
        symbol,
        side: "sell",
        correlationId: `${prefix}-${symbol}-${now}`,
        timestamp: now,
      },
    });
  }

  return signals;
}
