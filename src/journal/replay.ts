/**
 * State reconstruction (docs/DESIGN.md §2.4): rebuild the authoritative
 * AgentState by replaying the journal in sequence order. This is what runs on
 * startup so state survives a restart and can be reconciled against the broker.
 *
 * Replay is deterministic and derives only from recorded facts — it never
 * calls the risk engine or the broker. `fill_applied` records carry the filled
 * quantity and notional, so replaying them through `recordFill` reconstructs
 * positions, realized PnL, virtual equity, the high-water mark, and the
 * consecutive-loss counter exactly; `session_reset` records clear the daily
 * counters at the recorded boundary.
 */

import { AgentState } from "../state/agentState.js";
import type { Journal, JournalRecord } from "./journal.js";

/** Rebuild AgentState from an ordered list of journal records. */
export function reconstructState(
  records: JournalRecord[],
  startingEquityCents: bigint,
): AgentState {
  const state = new AgentState(startingEquityCents);
  const ordered = records.slice().sort((a, b) => a.seq - b.seq);

  for (const record of ordered) {
    switch (record.type) {
      case "fill_applied": {
        const data = record.data as JournalRecord<"fill_applied">["data"];
        state.addDailyNotional(data.filledNotionalCents);
        state.recordFill({
          symbol: data.symbol,
          side: data.side,
          qtyMicro: data.filledQtyMicro,
          notionalCents: data.filledNotionalCents,
        });
        break;
      }
      case "run_state_changed": {
        const data = record.data as JournalRecord<"run_state_changed">["data"];
        state.setRunState(data.to);
        break;
      }
      case "session_reset": {
        state.resetDaily();
        break;
      }
      default:
        break; // Other events are audit-only; they do not mutate state.
    }
  }

  return state;
}

/** Convenience: read a journal and reconstruct state from it. */
export function reconstructFromJournal(
  journal: Journal,
  startingEquityCents: bigint,
): AgentState {
  return reconstructState(journal.read(), startingEquityCents);
}
