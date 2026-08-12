/**
 * Live-mode runner (docs/DESIGN.md §4) — the top-level assembly that ties every
 * layer together into one runnable agent: broker + quotes + journal + state +
 * risk-gated execution, with startup reconciliation.
 *
 * `AgentRunner` is the composition root. It holds NO strategy: the only way a
 * trade happens is an external caller handing it an Intent via `submit`. The
 * runner fetches a trusted snapshot for that intent, and if none is available
 * it refuses to trade (fail-closed) rather than guessing a price.
 *
 * `assembleLiveAgent` builds the real stack (MCP broker + quotes over an
 * authenticated Robinhood session), reconstructs state from the journal, and
 * runs a startup reconciliation before returning. In `paper` mode the broker is
 * the SimulatedBrokerClient (no real orders) while quotes stay real, matching
 * the §5.3 paper-mode definition.
 */

import type { Intent, MarketSnapshot } from "../core/models.js";
import type { BrokerClient } from "../mcp/brokerClient.js";
import type { RiskLimits } from "../config/riskConfig.js";
import { loadRiskConfig } from "../config/riskConfig.js";
import { AgentState } from "../state/agentState.js";
import type { QuoteProvider } from "../ingestion/quoteProvider.js";
import { McpQuoteProvider } from "../ingestion/quoteProvider.js";
import type { Journal } from "../journal/journal.js";
import { JsonlJournal } from "../journal/journal.js";
import { reconstructFromJournal } from "../journal/replay.js";
import { ExecutionService, type ConfirmFn, type SubmitResult, type SettlementOptions } from "./executionService.js";
import { reconcilePositions, parseEquityPositions, type ReconciliationReport } from "./reconciliation.js";
import { killSwitch, enforceDrawdownPause, type KillSwitchReport } from "./controls.js";
import { verifyBrokerCaps, assertBrokerCapsAllowed, type BrokerCapReport } from "./brokerCaps.js";
import { detectStopLosses, type StopLossSignal } from "../risk/stopLoss.js";
import { parseAgenticAccount } from "./accounts.js";
import { connectRobinhood, type ConnectOptions } from "../mcp/connection.js";
import { McpBrokerClient } from "../mcp/mcpBrokerClient.js";
import { SimulatedBrokerClient } from "../mcp/simulatedBrokerClient.js";

/** Result of a runner submission: an execution outcome, or no trusted data. */
export type RunnerResult =
  | SubmitResult
  | { status: "no_data"; symbol: string; correlationId: string };

export interface AgentRunnerDeps {
  broker: BrokerClient;
  quotes: QuoteProvider;
  journal: Journal;
  state: AgentState;
  limits: RiskLimits;
  accountNumber: string;
  /** Required in `manual` mode. */
  confirm?: ConfirmFn;
  /** Injectable clock; defaults to Date.now. */
  clock?: () => number;
  /** Post-place settlement re-read (live only); disabled by default. */
  settlement?: SettlementOptions;
}

export class AgentRunner {
  private readonly execution: ExecutionService;
  private readonly clock: () => number;

  constructor(private readonly deps: AgentRunnerDeps) {
    this.clock = deps.clock ?? Date.now;
    this.execution = new ExecutionService(
      deps.broker,
      deps.state,
      deps.limits,
      deps.accountNumber,
      {
        journal: deps.journal,
        ...(deps.confirm ? { confirm: deps.confirm } : {}),
        ...(deps.settlement ? { settlement: deps.settlement } : {}),
      },
    );
  }

  get state(): AgentState {
    return this.deps.state;
  }

  get runState() {
    return this.deps.state.runState;
  }

  /** Compare internal state to broker holdings; pauses on any discrepancy. */
  reconcile(now?: number): Promise<ReconciliationReport> {
    return reconcilePositions({
      state: this.deps.state,
      broker: this.deps.broker,
      quotes: this.deps.quotes,
      accountNumber: this.deps.accountNumber,
      now: now ?? this.clock(),
      journal: this.deps.journal,
    });
  }

  /** Manual kill-switch: HALT the agent and cancel all working orders. */
  halt(now?: number): Promise<KillSwitchReport> {
    return killSwitch({
      state: this.deps.state,
      broker: this.deps.broker,
      accountNumber: this.deps.accountNumber,
      now: now ?? this.clock(),
      journal: this.deps.journal,
    });
  }

  /** Enforce the drawdown pause; returns true if a pause was triggered. */
  enforceDrawdown(now?: number): boolean {
    return enforceDrawdownPause({
      state: this.deps.state,
      limits: this.deps.limits,
      now: now ?? this.clock(),
      journal: this.deps.journal,
    });
  }

  /**
   * Roll over the session boundary: clear the daily counters (notional, realized
   * PnL, order count) and journal the boundary for audit. Virtual equity, the
   * high-water mark, positions, and the loss streak persist across sessions.
   */
  rolloverSession(now?: number): void {
    const state = this.deps.state;
    this.deps.journal.append({
      type: "session_reset",
      ts: now ?? this.clock(),
      data: {
        clearedNotionalCents: state.dailyNotionalCents(),
        clearedRealizedPnlCents: state.dailyRealizedPnlCents(),
        clearedOrderCount: state.dailyOrderCount(),
      },
    });
    state.resetDaily();
  }

  /**
   * Sweep open positions for stop-loss breaches and route each protective
   * reduce Intent through the normal risk-gated path. Returns each signal with
   * its execution result. A no-op when stop-loss is disabled or nothing breaches.
   */
  async sweepStopLosses(
    now?: number,
  ): Promise<Array<{ signal: StopLossSignal; result: RunnerResult }>> {
    const at = now ?? this.clock();
    const positions = await this.deps.broker.getEquityPositions(this.deps.accountNumber);
    if (positions.isError) return [];

    const signals = await detectStopLosses({
      state: this.deps.state,
      brokerPositions: parseEquityPositions(positions.data),
      quotes: this.deps.quotes,
      stopLossPctBps: this.deps.limits.stopLossPctBps,
      now: at,
    });

    const outcomes: Array<{ signal: StopLossSignal; result: RunnerResult }> = [];
    for (const signal of signals) {
      outcomes.push({ signal, result: await this.submit(signal.intent, at) });
    }
    return outcomes;
  }

  /**
   * Handle one externally-supplied Intent: fetch a trusted snapshot, then run
   * the risk-gated execution path. No trusted quote => no trade.
   */
  async submit(intent: Intent, now?: number): Promise<RunnerResult> {
    const at = now ?? this.clock();
    const snapshot: MarketSnapshot | undefined = await this.deps.quotes.getSnapshot(
      intent.symbol,
      at,
    );
    if (!snapshot) {
      // Record the intent even though it never reached the risk engine.
      this.deps.journal.append({
        type: "intent_received",
        correlationId: intent.correlationId,
        ts: at,
        data: { symbol: intent.symbol.toUpperCase(), side: intent.side },
      });
      return { status: "no_data", symbol: intent.symbol.toUpperCase(), correlationId: intent.correlationId };
    }
    return this.execution.submit(intent, snapshot, at);
  }
}

export interface AssembleLiveAgentOptions {
  /** Path to a JSON risk config; defaults to the built-in reference limits. */
  configPath?: string;
  /** Path to the durable journal. Default `journal.jsonl`. */
  journalPath?: string;
  /** Required in `manual` mode: human confirmation before each placement. */
  confirm?: ConfirmFn;
  /** Forwarded to the MCP connection (server URL, token store, callback port). */
  connect?: ConnectOptions;
  /** Proceed with `autonomous` mode even when broker caps can't be queried (§3.1). */
  allowUnverifiedBrokerCaps?: boolean;
  /** Override the post-place settlement re-read (live modes default to on). */
  settlement?: SettlementOptions;
}

export interface LiveAgent {
  runner: AgentRunner;
  /** The live broker client (diagnostics/verification; real orders go through the runner). */
  broker: BrokerClient;
  limits: RiskLimits;
  accountNumber: string;
  reconciliation: ReconciliationReport;
  brokerCaps: BrokerCapReport;
  close(): Promise<void>;
}

/**
 * Build the real agent over an authenticated Robinhood MCP session, reconstruct
 * state from the journal, and run startup reconciliation. Places no orders here.
 */
export async function assembleLiveAgent(
  options: AssembleLiveAgentOptions = {},
): Promise<LiveAgent> {
  const limits = loadRiskConfig(options.configPath);
  if (limits.mode === "manual" && !options.confirm) {
    throw new Error("manual mode requires a confirm callback");
  }

  const connection = await connectRobinhood(options.connect ?? {});
  try {
    // Real quotes in every mode; a simulated broker in paper mode so no live
    // orders can be placed while still exercising the full path.
    const mcpBroker = new McpBrokerClient(connection.client);
    const quotes = new McpQuoteProvider(mcpBroker);
    const broker: BrokerClient =
      limits.mode === "paper" ? new SimulatedBrokerClient() : mcpBroker;

    // Resolve the agentic account and verify broker caps from one accounts read.
    const accountsResult = await broker.getAccounts();
    if (accountsResult.isError) throw new Error("get_accounts returned an error");
    const account = parseAgenticAccount(accountsResult.data);
    const brokerCaps = verifyBrokerCaps(accountsResult.data, limits);
    assertBrokerCapsAllowed(brokerCaps, limits.mode, options.allowUnverifiedBrokerCaps === true);

    const journal = new JsonlJournal(options.journalPath ?? "journal.jsonl");
    const state = reconstructFromJournal(journal, limits.virtualEquityStartCents);

    // Real fills settle ~1s after the place response, so re-read to book the
    // real execution instead of the assumed price. Off for the paper simulator.
    const settlement: SettlementOptions =
      options.settlement ?? (limits.mode === "paper" ? { attempts: 0 } : { attempts: 6, delayMs: 750 });

    const runner = new AgentRunner({
      broker,
      quotes,
      journal,
      state,
      limits,
      accountNumber: account.accountNumber,
      settlement,
      ...(options.confirm ? { confirm: options.confirm } : {}),
    });

    const reconciliation = await runner.reconcile();

    return {
      runner,
      broker,
      limits,
      accountNumber: account.accountNumber,
      reconciliation,
      brokerCaps,
      close: connection.close,
    };
  } catch (err) {
    await connection.close();
    throw err;
  }
}
