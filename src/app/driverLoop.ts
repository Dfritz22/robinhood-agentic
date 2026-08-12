/**
 * DriverLoop — the autonomous scheduler that turns the reactive AgentRunner into
 * a running agent (docs/DESIGN.md §4). It owns the control cadence, NOT the
 * decisions: each tick runs the safety pipeline, then asks an injected strategy
 * seam for Intents and routes every one through the runner's risk-gated path.
 *
 * This file contains NO strategy logic. `IntentSource` is the single seam where
 * a strategy plugs in; it receives only a read-only context (clock + state view
 * + run state) and returns Intents. The risk module remains the sole authority
 * over whether any of those Intents actually trade — the loop never sizes,
 * overrides, or second-guesses a decision.
 *
 * Per tick, in order:
 *   1. HALTED -> stop (absolute; nothing else runs).
 *   2. Session boundary -> rolloverSession (clears daily counters on a new day).
 *   3. reconcile() -> pauses on any position discrepancy.
 *   4. enforceDrawdown() -> pauses on a drawdown breach.
 *   5. sweepStopLosses() -> protective, risk-reducing exits.
 *   6. strategy.proposeIntents(ctx) -> runner.submit(each).
 *
 * The clock and sleep are injected so the loop is fully deterministic in tests.
 */

import type { AgentRunner, RunnerResult } from "./agentRunner.js";
import type { Intent } from "../core/models.js";
import type { RiskStateView, RunState } from "../state/agentState.js";
import type { StopLossSignal } from "../risk/stopLoss.js";

/** Read-only context handed to the strategy seam. Never mutable state. */
export interface StrategyContext {
  now: number;
  state: RiskStateView;
  runState: RunState;
}

/**
 * The single seam a strategy implements. Given a read-only context, return the
 * Intents to attempt this tick (empty = do nothing). The strategy MUST NOT place
 * orders or mutate state; it only proposes. Sync or async.
 */
export type IntentSource = (ctx: StrategyContext) => Intent[] | Promise<Intent[]>;

/** Structured outcome of one tick, for observability and tests. */
export interface TickReport {
  now: number;
  runState: RunState;
  /** A new session boundary was crossed and daily counters were rolled over. */
  sessionRolled: boolean;
  /** reconcile() completed without flagging a discrepancy. */
  reconciled: boolean;
  /** reconcile() or enforceDrawdown() moved the agent to PAUSED this tick. */
  paused: boolean;
  /** Protective stop-loss exits routed this tick. */
  stopLosses: Array<{ signal: StopLossSignal; result: RunnerResult }>;
  /** Strategy-proposed intents and their execution results. */
  submitted: Array<{ intent: Intent; result: RunnerResult }>;
  /** Set when the whole tick was skipped (currently only "halted"). */
  skipped?: "halted";
}

export interface DriverLoopDeps {
  runner: AgentRunner;
  /** The strategy seam. NO strategy lives in this loop. */
  strategy: IntentSource;
  /** Cadence between ticks while running, in ms. */
  tickIntervalMs: number;
  /** IANA tz for the session-boundary (calendar-day) key. Default NY. */
  sessionTz?: string;
  /** Injectable clock; defaults to Date.now. */
  clock?: () => number;
  /** Injectable sleep; defaults to real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Optional line logger for run visibility. */
  logger?: (message: string) => void;
}

/** Local calendar-day key (YYYY-MM-DD) in `tz`, for session-boundary detection. */
function localDateKey(epochMs: number, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(epochMs));
  const y = parts.find((p) => p.type === "year")?.value ?? "0000";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${d}`;
}

export class DriverLoop {
  private readonly clock: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly sessionTz: string;
  private readonly log: (message: string) => void;
  private running = false;
  /** null until the first tick establishes the current session key. */
  private lastSessionKey: string | null = null;

  constructor(private readonly deps: DriverLoopDeps) {
    this.clock = deps.clock ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.sessionTz = deps.sessionTz ?? "America/New_York";
    this.log = deps.logger ?? (() => {});
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Run continuously until stop() or a HALT. Resolves when the loop ends. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.log("driver loop started");
    while (this.running) {
      const report = await this.runOnce();
      if (report.runState === "HALTED") {
        this.log("driver loop stopping: agent HALTED");
        this.running = false;
        break;
      }
      if (!this.running) break;
      await this.sleep(this.deps.tickIntervalMs);
    }
    this.log("driver loop ended");
  }

  /** Request the loop to stop after the current tick. */
  stop(): void {
    this.running = false;
  }

  /** Execute exactly one control tick. Safe to call directly in tests. */
  async runOnce(now?: number): Promise<TickReport> {
    const at = now ?? this.clock();
    const runner = this.deps.runner;

    // 1. HALTED is absolute: nothing runs.
    if (runner.runState === "HALTED") {
      return this.report(at, "HALTED", { sessionRolled: false, reconciled: false, paused: false, skipped: "halted" });
    }

    // 2. Session boundary: roll daily counters over on a new calendar day.
    const sessionRolled = this.maybeRollSession(at);

    // 3. Reconcile internal state against broker holdings (may PAUSE).
    const reconciliation = await runner.reconcile(at);
    const reconciled = reconciliation.ok;
    if (!reconciled) this.log(`reconcile flagged a discrepancy at ${at}; agent paused`);

    // 4. Drawdown guard (may PAUSE).
    const drawdownPaused = runner.enforceDrawdown(at);
    const paused = reconciliation.paused || drawdownPaused;

    // 5. Protective, risk-reducing stop-loss exits.
    const stopLosses = await runner.sweepStopLosses(at);

    // 6. Strategy seam: propose Intents, route each through the runner. The risk
    //    module filters (e.g. rejects new risk while PAUSED); the loop does not.
    const ctx: StrategyContext = { now: at, state: runner.state, runState: runner.runState };
    const proposed = await this.deps.strategy(ctx);
    const submitted: Array<{ intent: Intent; result: RunnerResult }> = [];
    for (const intent of proposed) {
      const result = await runner.submit(intent, at);
      submitted.push({ intent, result });
    }

    return this.report(at, runner.runState, { sessionRolled, reconciled, paused, stopLosses, submitted });
  }

  /** Roll the session over when the local calendar day changes. */
  private maybeRollSession(at: number): boolean {
    const key = localDateKey(at, this.sessionTz);
    if (this.lastSessionKey === null) {
      // First tick just records the current session; nothing to roll yet.
      this.lastSessionKey = key;
      return false;
    }
    if (key !== this.lastSessionKey) {
      this.deps.runner.rolloverSession(at);
      this.lastSessionKey = key;
      this.log(`session boundary crossed -> ${key}; daily counters rolled over`);
      return true;
    }
    return false;
  }

  private report(
    now: number,
    runState: RunState,
    parts: Partial<TickReport> & Pick<TickReport, "sessionRolled" | "reconciled" | "paused">,
  ): TickReport {
    return {
      now,
      runState,
      sessionRolled: parts.sessionRolled,
      reconciled: parts.reconciled,
      paused: parts.paused,
      stopLosses: parts.stopLosses ?? [],
      submitted: parts.submitted ?? [],
      ...(parts.skipped ? { skipped: parts.skipped } : {}),
    };
  }
}
