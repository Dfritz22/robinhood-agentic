/**
 * Journal — the append-only, immutable audit log (docs/DESIGN.md §2.4, §3.5).
 *
 * Every material event (risk decision + full trace, review, placement, fill,
 * run-state transition) is recorded as one record with a monotonic sequence
 * number and a wall-clock timestamp. The log is the source of truth: on
 * startup the agent's state is REBUILT from it (see reconstructState) and
 * reconciled against the broker. Records are never mutated or deleted.
 *
 * Money values are bigint cents; JSON cannot represent bigint, so records are
 * encoded with a tagged codec ({"__bigint__":"123"}) that round-trips exactly.
 */

import { appendFileSync, existsSync, readFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { EquityOrder, Rejection } from "../core/models.js";
import type { ReasonCode, RiskCheckResult } from "../risk/riskModule.js";
import type { RunState } from "../state/agentState.js";
import type { BrokerResult, ReviewResult } from "../mcp/brokerClient.js";

export type JournalEventType =
  | "intent_received"
  | "risk_approved"
  | "risk_rejected"
  | "order_reviewed"
  | "review_failed"
  | "order_declined"
  | "order_placed"
  | "place_failed"
  | "fill_applied"
  | "run_state_changed"
  | "session_reset";

/** Event-specific payloads, keyed by type. */
export interface JournalEventData {
  intent_received: { symbol: string; side: "buy" | "sell" };
  risk_approved: { order: EquityOrder; trace: RiskCheckResult[] };
  risk_rejected: { rejection: Rejection & { reasonCode: ReasonCode }; trace: RiskCheckResult[] };
  order_reviewed: { review: ReviewResult };
  review_failed: { review: ReviewResult };
  order_declined: { review: ReviewResult };
  order_placed: { placement: BrokerResult };
  place_failed: { placement: BrokerResult };
  fill_applied: {
    symbol: string;
    side: "buy" | "sell";
    filledNotionalCents: bigint;
    /** Shares filled, in micro-shares (1e6). */
    filledQtyMicro: bigint;
    /** Fill price in cents (broker execution price, or assumed snapshot last). */
    priceCents: bigint;
    /** Whether the fill came from a broker execution or an assumed price. */
    fillSource: "broker" | "assumed";
    /** Realized PnL booked by this fill (signed cents; 0 for buys). */
    realizedPnlCents: bigint;
    /** Resulting position after the fill. */
    positionQtyMicro: bigint;
    positionCostCents: bigint;
    /** Virtual equity after the fill. */
    virtualEquityCents: bigint;
    dailyNotionalCents: bigint;
  };
  run_state_changed: { from: RunState; to: RunState };
  session_reset: {
    clearedNotionalCents: bigint;
    clearedRealizedPnlCents: bigint;
    clearedOrderCount: number;
  };
}

/** What a caller submits; the journal stamps `seq` and (if absent) `ts`. */
export interface JournalInput<T extends JournalEventType = JournalEventType> {
  type: T;
  correlationId?: string;
  data: JournalEventData[T];
  /** Event time in epoch ms; injected for determinism. Defaults to Date.now(). */
  ts?: number;
}

/** A persisted record: the input plus a monotonic sequence number and stamp. */
export interface JournalRecord<T extends JournalEventType = JournalEventType> {
  seq: number;
  ts: number;
  type: T;
  correlationId?: string;
  data: JournalEventData[T];
}

export interface Journal {
  /** Append one record atomically; returns the stamped record. */
  append<T extends JournalEventType>(event: JournalInput<T>): JournalRecord<T>;
  /** Read every record in append order. */
  read(): JournalRecord[];
}

const BIGINT_TAG = "__bigint__";

function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? { [BIGINT_TAG]: value.toString() } : value;
}

function bigintReviver(_key: string, value: unknown): unknown {
  if (
    value !== null &&
    typeof value === "object" &&
    BIGINT_TAG in value &&
    typeof (value as Record<string, unknown>)[BIGINT_TAG] === "string"
  ) {
    return BigInt((value as Record<string, string>)[BIGINT_TAG]!);
  }
  return value;
}

export function encodeRecord(record: JournalRecord): string {
  return JSON.stringify(record, bigintReplacer);
}

export function decodeRecord(line: string): JournalRecord {
  return JSON.parse(line, bigintReviver) as JournalRecord;
}

/** In-memory journal, for tests and paper runs that need no durability. */
export class InMemoryJournal implements Journal {
  private records: JournalRecord[] = [];
  private nextSeq = 0;

  append<T extends JournalEventType>(event: JournalInput<T>): JournalRecord<T> {
    const record: JournalRecord<T> = {
      seq: this.nextSeq++,
      ts: event.ts ?? Date.now(),
      type: event.type,
      ...(event.correlationId !== undefined ? { correlationId: event.correlationId } : {}),
      data: event.data,
    };
    // Round-trip through the codec so in-memory behaves identically to on-disk.
    this.records.push(decodeRecord(encodeRecord(record)) as JournalRecord<T>);
    return record;
  }

  read(): JournalRecord[] {
    return this.records.slice();
  }
}

/**
 * Durable, append-only JSONL journal. One record per line, encoded with the
 * bigint-safe codec. On construction it scans any existing file to continue the
 * sequence numbering, so restarts never reuse a `seq`.
 */
export class JsonlJournal implements Journal {
  private nextSeq: number;

  constructor(private readonly path: string) {
    const existing = this.read();
    const last = existing.at(-1);
    this.nextSeq = last ? last.seq + 1 : 0;
    const dir = dirname(path);
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  append<T extends JournalEventType>(event: JournalInput<T>): JournalRecord<T> {
    const record: JournalRecord<T> = {
      seq: this.nextSeq++,
      ts: event.ts ?? Date.now(),
      type: event.type,
      ...(event.correlationId !== undefined ? { correlationId: event.correlationId } : {}),
      data: event.data,
    };
    appendFileSync(this.path, encodeRecord(record) + "\n", { mode: 0o600 });
    return record;
  }

  read(): JournalRecord[] {
    if (!existsSync(this.path)) return [];
    const text = readFileSync(this.path, "utf8");
    const records: JournalRecord[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length > 0) records.push(decodeRecord(trimmed));
    }
    return records;
  }
}
