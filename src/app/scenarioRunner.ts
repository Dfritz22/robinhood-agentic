/**
 * scenarioRunner — an offline, deterministic walk-through that makes the RISK
 * CONTROLS observable (docs/DESIGN.md §3, §4). Unlike paperDemo (which shows the
 * happy-path buy/reject/sell), this drives the AgentRunner composition root
 * through the newer machinery so you can watch each control fire:
 *
 *   1. open a position (real fill accounting)
 *   2. stop-loss sweep on a price crash -> protective reduce
 *   3. drawdown breach -> automatic PAUSE
 *   4. while PAUSED: a new buy is rejected, but a risk-reducing sell still clears
 *   5. kill-switch -> HALT + cancel working orders
 *   6. session rollover -> daily counters reset, equity/positions persist
 *
 * There is NO strategy and NO network: intents are fixtures, fills are simulated,
 * quotes are hand-set. The drawdown threshold is deliberately set low so the
 * pause is visible within a short scenario.
 *
 * Run: npm run scenario
 */

import { AgentRunner } from "./agentRunner.js";
import { SimulatedBrokerClient } from "../mcp/simulatedBrokerClient.js";
import { AgentState } from "../state/agentState.js";
import { DEFAULT_RAW_CONFIG, normalizeRiskConfig } from "../config/riskConfig.js";
import { formatCents, parseMoneyToCents } from "../core/money.js";
import { InMemoryJournal } from "../journal/journal.js";
import type { QuoteProvider } from "../ingestion/quoteProvider.js";
import type { BrokerResult, EquityOrderQuery } from "../mcp/brokerClient.js";
import type { Intent, MarketSnapshot } from "../core/models.js";

/** A sim broker whose positions/working-orders are scriptable for the scenario. */
class ScriptedBroker extends SimulatedBrokerClient {
  positions: Array<{ symbol: string; quantity: string }> = [];
  workingOrders: Array<{ order_id: string; symbol: string; state: string }> = [];
  cancelled: string[] = [];

  override getEquityPositions(accountNumber: string): Promise<BrokerResult> {
    return Promise.resolve({ data: { account_number: accountNumber, positions: this.positions }, isError: false });
  }

  override getEquityOrders(query: EquityOrderQuery): Promise<BrokerResult> {
    return Promise.resolve({ data: { account_number: query.accountNumber, orders: this.workingOrders }, isError: false });
  }

  override cancelEquityOrder(accountNumber: string, orderId: string): Promise<BrokerResult> {
    this.cancelled.push(orderId);
    this.workingOrders = this.workingOrders.filter((o) => o.order_id !== orderId);
    return Promise.resolve({ data: { simulated: true, account_number: accountNumber, order_id: orderId, state: "cancelled" }, isError: false });
  }
}

/** A quote provider whose last price can be changed between steps. */
class MutableQuoteProvider implements QuoteProvider {
  private readonly prices = new Map<string, string>();
  constructor(private readonly source = "scenario") {}
  set(symbol: string, last: string): void {
    this.prices.set(symbol.toUpperCase(), last);
  }
  getSnapshot(symbol: string, now: number): Promise<MarketSnapshot | undefined> {
    const last = this.prices.get(symbol.toUpperCase());
    if (!last) return Promise.resolve(undefined);
    return Promise.resolve({ symbol: symbol.toUpperCase(), last, receivedAt: now - 100, source: this.source });
  }
}

function microToShares(micro: bigint): string {
  const whole = micro / 1_000_000n;
  const frac = (micro % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function heading(title: string): void {
  console.log(`\n=== ${title} ===`);
}

function kv(label: string, value: string): void {
  console.log(`  ${label.padEnd(18)} ${value}`);
}

function buy(symbol: string, cid: string, ts: number): Intent {
  return { symbol, side: "buy", correlationId: cid, timestamp: ts };
}

async function main(): Promise<void> {
  // Low drawdown threshold so the pause is visible within a short run; every
  // other limit is the reference default.
  const limits = normalizeRiskConfig({
    ...DEFAULT_RAW_CONFIG,
    risk: {
      ...DEFAULT_RAW_CONFIG.risk,
      max_drawdown_pct: 0.002, // 0.2% — demo-visible
      allow_risk_reducing_when_paused: true,
    },
  });

  const broker = new ScriptedBroker({ accountNumber: "PAPER-SCENARIO" });
  const state = new AgentState(parseMoneyToCents("10000.00"));
  const quotes = new MutableQuoteProvider();
  const journal = new InMemoryJournal();
  const runner = new AgentRunner({ broker, quotes, journal, state, limits, accountNumber: "PAPER-SCENARIO" });

  const syncBroker = (): void => {
    broker.positions = state.heldSymbols().map((symbol) => ({ symbol, quantity: microToShares(state.positionQtyMicro(symbol)) }));
  };
  const printState = (): void => {
    kv("run state", runner.runState);
    kv("virtual equity", `$${formatCents(state.virtualEquityCents())}`);
    kv("daily notional", `$${formatCents(state.dailyNotionalCents())}`);
    const held = state.heldSymbols();
    kv("AAPL position", held.includes("AAPL") ? `$${formatCents(state.positionValueCents("AAPL"))} (${microToShares(state.positionQtyMicro("AAPL"))} sh)` : "(none)");
  };

  let t = Date.parse("2026-08-10T14:00:00Z"); // 10:00 ET, inside window

  heading("1. Open a position (two $100 buys of AAPL @ $200)");
  quotes.set("AAPL", "200.00");
  await runner.submit(buy("AAPL", "open-1", t), t);
  await runner.submit(buy("AAPL", "open-2", t), t);
  syncBroker();
  printState();

  heading("2. Price crashes to $150 — stop-loss sweep fires a protective sell");
  t += 1000;
  quotes.set("AAPL", "150.00");
  const sweep1 = await runner.sweepStopLosses(t);
  for (const { signal, result } of sweep1) {
    kv("stop-loss signal", `${signal.intent.symbol} sell (${result.status})`);
  }
  syncBroker();
  printState();

  heading("3. Enforce drawdown — realized loss breaches the 0.2% cap -> PAUSE");
  t += 1000;
  const paused = runner.enforceDrawdown(t);
  kv("drawdown paused", String(paused));
  printState();

  heading("4a. While PAUSED: a new BUY is rejected");
  t += 1000;
  const buyWhilePaused = await runner.submit(buy("AAPL", "paused-buy", t), t);
  kv("buy status", buyWhilePaused.status);
  if (buyWhilePaused.status === "rejected") kv("reason", buyWhilePaused.rejection.reasonCode);

  heading("4b. While PAUSED: a risk-reducing SELL still clears (opt-in)");
  const sweep2 = await runner.sweepStopLosses(t);
  for (const { signal, result } of sweep2) {
    kv("stop-loss signal", `${signal.intent.symbol} sell (${result.status})`);
  }
  syncBroker();
  printState();

  heading("5. Kill-switch — HALT and cancel a working order");
  t += 1000;
  broker.workingOrders = [{ order_id: "ORD-1", symbol: "AAPL", state: "confirmed" }];
  const killed = await runner.halt(t);
  kv("halted", String(killed.halted));
  kv("cancelled", killed.cancelled.join(", ") || "(none)");
  const afterHalt = await runner.submit(buy("AAPL", "halted-buy", t), t);
  kv("post-halt buy", afterHalt.status);
  if (afterHalt.status === "rejected") kv("reason", afterHalt.rejection.reasonCode);
  printState();

  heading("6. Session rollover — daily counters reset, equity & positions persist");
  t += 1000;
  kv("daily before", `$${formatCents(state.dailyNotionalCents())}`);
  runner.rolloverSession(t);
  kv("daily after", `$${formatCents(state.dailyNotionalCents())}`);
  printState();

  console.log(`\nJournal: ${journal.read().length} audit records written.`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
