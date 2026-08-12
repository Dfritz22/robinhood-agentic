# Deterministic, Risk-Controlled Trading Agent — Software Design Document

**Status:** Draft v1.0
**Scope:** System architecture, components, data flow, safety mechanisms, and constraints.
**Explicit non-goal:** This document and the system it describes contain **no trading strategy, no signals, and no financial recommendations.** All strategy logic is treated as an opaque, user-supplied plugin. The agent is an *execution and risk-control framework only*.

---

## 0. Document Conventions

- **MUST / MUST NOT / SHOULD / MAY** follow RFC 2119 semantics.
- "MCP" refers to the Model Context Protocol integration surface used to reach Robinhood's agentic trading tools (e.g., `place_order`, `get_positions`, `get_quote`).
- "Virtual equity" refers to an internal, agent-tracked equity figure used for position sizing. It is a control variable, **not** a brokerage balance and **not** investment advice.
- All monetary values are handled as integer minor units (cents) or `Decimal`, never floats.

---

## 1. System Overview

### 1.1 Purpose

The agent is a **deterministic execution and risk-governance layer** that sits between an external, user-supplied decision source and a broker's order-execution API (Robinhood via MCP).

Its responsibilities are strictly limited to:

1. Ingesting market/reference data from external providers.
2. Receiving abstract *signals* from a pluggable strategy module (which this project does **not** implement or recommend).
3. Validating every signal against a **hard, deterministic risk envelope**.
4. Translating approved signals into broker-formatted orders via the MCP layer.
5. Tracking state (virtual equity, PnL, positions, audit logs) and feeding fills back into the control loop.

The agent **does not decide what to trade or when**. It only decides **whether a proposed action is permitted** under configured risk rules, and if so, executes it faithfully and reproducibly.

### 1.2 Design Principles

| Principle | Meaning |
|-----------|---------|
| **Determinism** | Given identical inputs (signal + state + config), the agent MUST produce identical decisions. No randomness, no wall-clock-dependent branching except explicit time-window checks. |
| **Fail-closed** | Any ambiguity, error, missing data, or limit breach results in *rejection* of the order, never in a permissive default. |
| **Separation of concerns** | Data, strategy, risk, and execution are independent modules with narrow interfaces. |
| **Defense in depth** | Risk caps are enforced *both* in the agent's code *and* configured in Robinhood's native agentic-trading limits. |
| **Auditability** | Every decision, input, and outcome is logged immutably. |
| **No advice** | The system contains no logic that constitutes a recommendation to buy or sell. |

### 1.3 High-Level Architecture

```mermaid
flowchart LR
    subgraph External
        MD[Market Data Providers]
        STRAT[User-Supplied Strategy Plugin]
    end

    subgraph Agent[Deterministic Trading Agent]
        ING[Data Ingestion Layer]
        DE[Decision Engine - placeholder/passthrough]
        RISK[Risk Management Module]
        STATE[State & Ledger]
        MCP[MCP Integration Layer]
        CFG[Configuration System]
        LOG[Audit & Logging]
    end

    subgraph Broker
        RH[(Robinhood via MCP)]
    end

    MD --> ING
    ING --> DE
    STRAT --> DE
    DE -->|Signal| RISK
    CFG --> RISK
    STATE --> RISK
    RISK -->|Approved Order| MCP
    RISK -->|Rejected| LOG
    MCP --> RH
    RH -->|Fills / Positions| MCP
    MCP --> STATE
    STATE --> LOG
    RISK --> LOG
    MCP --> LOG
```

### 1.4 Separation of Concerns

The three tiers are strictly firewalled:

- **Data sources** know nothing about strategy or execution. They emit normalized market/reference data.
- **Strategy logic** (external, out of scope) knows nothing about broker APIs or account balances. It emits abstract `Signal` objects (symbol + direction + optional strength). It **cannot** place orders directly.
- **MCP execution** knows nothing about *why* an order exists. It only receives fully-validated, fully-sized `Order` objects from the risk module and transmits them.

No module may bypass the risk layer. The risk module is the **only** component permitted to hand an order to the MCP layer.

---

## 2. Core Components

### 2.1 Data Ingestion Layer

**Responsibility:** Acquire, normalize, timestamp, and cache external market/reference data.

- **Inputs:** REST/WebSocket feeds from market-data providers; broker quotes via MCP `get_quote`.
- **Outputs:** Normalized `MarketSnapshot` objects (symbol, bid, ask, last, timestamp, source, staleness).
- **Behaviors:**
  - Normalize heterogeneous provider formats into one internal schema.
  - Attach **staleness metadata**; downstream risk checks reject orders on stale data.
  - Rate-limit and back off on provider errors.
  - Never blocks the control loop indefinitely — enforces per-request timeouts.
- **Constraints:**
  - MUST tag every snapshot with `source` and `received_at`.
  - MUST NOT interpolate or fabricate missing prices.
  - Redundant providers MAY be used for cross-validation; disagreement beyond a configurable tolerance flags data as untrusted (fail-closed).

### 2.2 Deterministic Decision Engine (Placeholder)

**Responsibility:** A thin, deterministic pass-through/adapter that receives the external strategy's `Signal` and the current `MarketSnapshot`, and produces a normalized **`Intent`** for the risk module.

> **Important:** This module contains **no trading strategy**. It is a placeholder/adapter. Its reference implementation simply validates and forwards signals. Any actual decision logic is the responsibility of the external, user-supplied plugin, which is explicitly **out of scope** for this project.

- **Inputs:** `Signal` (from strategy plugin), `MarketSnapshot`.
- **Outputs:** `Intent` — `{ symbol, side, requested_notional_hint?, timestamp, correlation_id }`.
- **Determinism guarantees:**
  - No randomness.
  - No external state mutation.
  - Pure function of `(Signal, MarketSnapshot, Config)`.
- **Placeholder reference behavior:** echoes the signal into an `Intent` with a `correlation_id` and defers *all* sizing to the risk module.

### 2.3 Risk Management Module

**Responsibility:** The heart of the system. Converts an `Intent` into either a fully-sized, validated `Order` or a `Rejection`. **This is the only component that may authorize execution.**

Deterministic checks (evaluated in fixed order, fail-closed):

1. **Kill-switch / pause state** — if paused, reject.
2. **Data freshness** — reject if snapshot staleness exceeds `max_quote_age`.
3. **Symbol allow-list** — reject symbols not on the configured whitelist.
4. **Trading-window check** — reject outside configured hours.
5. **Position sizing** — compute order size *proportional to virtual equity* (see §3.2).
6. **Per-order cap** — clamp/reject if size exceeds `max_order_notional`.
7. **Position concentration cap** — reject if resulting position exceeds `max_position_pct` of virtual equity.
8. **Daily notional cap** — reject if cumulative traded notional today would exceed `max_daily_notional`.
9. **Drawdown check** — reject if current drawdown exceeds `max_drawdown_pct` (see §3.4).
10. **Loss-scaling adjustment** — reduce size after losses (see §3.3).
11. **Sanity bounds** — reject non-positive sizes, NaN, or out-of-range values.

Output: `Order { symbol, side, quantity/notional, order_type, limit_price?, correlation_id, risk_trace }` **or** `Rejection { reason_code, detail, correlation_id }`.

Every decision (approve *and* reject) carries a `risk_trace` — the ordered list of checks evaluated and their results — for the audit log.

### 2.4 State Tracking & Ledger

**Responsibility:** Maintain the authoritative internal state that risk decisions depend on.

Tracked state:

- **Virtual equity** — the sizing base. Updated only from realized/unrealized PnL per configured policy.
- **Open positions** — reconciled against broker `get_positions`.
- **Realized & unrealized PnL** — per position and aggregate.
- **Daily counters** — cumulative notional, order count, realized PnL (reset at configured session boundary).
- **High-water mark** — peak virtual equity, used for drawdown computation.
- **Consecutive-loss counter** — drives loss-scaling.

Constraints:

- State transitions MUST be atomic and journaled (append-only event log + derived snapshots).
- On startup, state MUST be reconstructed from the journal and reconciled against the broker; discrepancies trigger a **safe pause** rather than silent correction.
- All money math uses `Decimal`/integer cents.

### 2.5 MCP Integration Layer

**Responsibility:** The sole adapter to Robinhood's agentic tools. Wraps MCP tool calls behind a stable internal interface.

Exposed operations (internal interface):

| Internal method | MCP tool | Direction |
|-----------------|----------|-----------|
| `get_quote(symbol)` | `get_quote` | read |
| `get_positions()` | `get_positions` | read |
| `place_order(order)` | `place_order` | write |
| `get_order_status(id)` | (broker order status) | read |
| `cancel_order(id)` | (broker cancel) | write |

Behaviors:

- **Idempotency:** every `place_order` carries the `correlation_id` as a client order reference to prevent duplicate submission on retry.
- **Retry policy:** read operations retry with backoff; **write operations do NOT auto-retry** on ambiguous failure — they reconcile via `get_order_status` first (fail-closed against double-execution).
- **Schema validation:** validates every outbound order against the MCP tool schema before sending; malformed orders are rejected locally, never sent.
- **Response normalization:** maps broker fills/errors into internal `Fill` / `ExecError` events.

Constraints:

- The MCP layer MUST NOT contain any risk or sizing logic. It executes exactly what the risk module approved.
- All broker-native agentic limits (max order size, daily caps) MUST be configured to be **equal to or tighter than** the agent's own caps (see §3.1).

### 2.6 Configuration System

**Responsibility:** Load, validate, and expose immutable-per-run configuration for user-defined limits.

- **Format:** declarative file (YAML/JSON/TOML) + environment overrides for secrets.
- **Loaded once at startup**, validated against a schema; invalid config aborts startup (fail-closed).
- **Hot-reload:** NOT permitted for risk limits during a run (prevents mid-session weakening of controls). A restart is required to change caps.
- **Secrets** (API keys, MCP credentials) come from the environment / secret store, never the committed config file.

Representative schema (illustrative, non-strategy):

```yaml
mode: paper            # paper | manual | autonomous
account:
  virtual_equity_start: 10000.00
risk:
  max_order_notional: 250.00
  max_daily_notional: 1000.00
  max_position_pct: 0.10          # per-symbol cap vs virtual equity
  max_drawdown_pct: 0.15          # pause threshold
  base_risk_fraction: 0.01        # sizing fraction of virtual equity
  loss_scaling:
    enabled: true
    reduction_per_loss: 0.25      # cut size 25% per consecutive loss
    max_reduction: 0.75
  stop_loss_pct: 0.05             # per-position hard stop
data:
  max_quote_age_ms: 2000
  provider_disagreement_tolerance: 0.002
execution:
  symbol_allow_list: ["AAPL", "MSFT"]
  trading_window: { start: "09:35", end: "15:55", tz: "America/New_York" }
```

---

## 3. Risk Controls

### 3.1 Dual-Enforced Hard Caps

Every hard cap MUST be enforced in **two independent places**:

1. **In the agent** (risk module) — rejects before the order is ever sent.
2. **In Robinhood's agentic trading settings** — a broker-side ceiling that holds even if the agent misbehaves.

The broker-side limits MUST be configured **at least as tight** as the agent's. This guarantees that a bug in the agent cannot exceed the broker's ceiling, and vice-versa. Startup SHOULD verify (where the MCP surface allows querying limits) that agent caps ≤ broker caps and refuse to run `autonomous` mode otherwise.

### 3.2 Proportional Position Sizing

Order size is derived from **virtual equity**, never a fixed lot:

```
base_size_notional = virtual_equity * base_risk_fraction
```

The result is then subject to loss-scaling (§3.3) and clamped by `max_order_notional`, `max_position_pct`, and remaining `max_daily_notional`. If any clamp drives size below a configured minimum, the order is **rejected**, not rounded up.

This is a *mechanical sizing rule*, not a strategy: it answers "how large may this action be," not "should this action occur."

### 3.3 Automatic Size Reduction After Losses

A `consecutive_loss_counter` increases on each realized-loss fill and resets on a realized gain. Effective sizing fraction:

```
reduction = min(reduction_per_loss * consecutive_losses, max_reduction)
effective_fraction = base_risk_fraction * (1 - reduction)
```

This monotonically shrinks exposure during losing streaks and restores it after a win. Deterministic and bounded by `max_reduction`.

### 3.4 Pause, Stop-Loss & Drawdown Rules

- **Drawdown pause:** if `(high_water_mark - virtual_equity) / high_water_mark >= max_drawdown_pct`, the agent enters **PAUSED** state. In PAUSED state all new `Intents` are rejected; only risk-reducing actions (closing/reducing existing positions) MAY be allowed per config. Exit from PAUSED requires explicit operator action.
- **Per-position stop-loss:** if an open position's unrealized loss breaches `stop_loss_pct`, the risk module emits a **close/reduce Intent** internally (a mechanical protective action, not a strategy signal) and routes it through normal validation + MCP.
- **Manual kill-switch:** an operator command immediately transitions the agent to **HALTED**, cancels working orders (via MCP `cancel_order`), and blocks all execution.
- **Data-loss pause:** loss of trusted market data (staleness or provider disagreement) pauses new opening orders.

State machine:

```mermaid
stateDiagram-v2
    [*] --> RUNNING
    RUNNING --> PAUSED: drawdown / data loss
    RUNNING --> HALTED: kill-switch
    PAUSED --> RUNNING: operator resume
    PAUSED --> HALTED: kill-switch
    HALTED --> [*]
```

### 3.5 Logging & Audit Trail

- **Append-only, immutable** event log of: every ingested snapshot reference, every `Signal`, every `Intent`, every risk decision with full `risk_trace`, every MCP request/response, every `Fill`, and every state transition.
- Each record carries `correlation_id`, timestamps (event + wall clock), and a monotonically increasing sequence number.
- Logs MUST be sufficient to **reconstruct any decision** deterministically after the fact.
- Sensitive credentials MUST be redacted from logs.
- Recommended: structured JSON logs + periodic integrity checksums.

---

## 4. Execution Flow

### 4.1 End-to-End Sequence

```mermaid
sequenceDiagram
    participant STRAT as Strategy Plugin (external)
    participant DE as Decision Engine
    participant RISK as Risk Module
    participant STATE as State/Ledger
    participant MCP as MCP Layer
    participant RH as Robinhood

    STRAT->>DE: Signal(symbol, side)
    DE->>RISK: Intent(correlation_id)
    RISK->>STATE: read virtual_equity, positions, daily counters
    RISK->>RISK: run ordered checks (fail-closed)
    alt Rejected
        RISK-->>STRAT: Rejection(reason_code)
        RISK->>STATE: log rejection
    else Approved
        RISK->>MCP: Order(sized, validated)
        MCP->>MCP: schema-validate + attach client ref
        MCP->>RH: place_order
        RH-->>MCP: ack / order_id
        RH-->>MCP: Fill event
        MCP->>STATE: update positions, PnL, counters
        STATE->>STATE: recompute equity, drawdown, loss counter
        STATE->>RISK: updated state (next cycle)
    end
```

### 4.2 Signal Reception

The strategy plugin calls a narrow interface (`submit_signal(Signal)`). The agent never imports strategy internals. A malformed or out-of-scope signal is rejected at the boundary.

### 4.3 Risk Validation / Rejection

The risk module runs the ordered check pipeline (§2.3). Any failed check short-circuits to a `Rejection` with a machine-readable `reason_code`. Approvals produce a fully-sized `Order`. No partial or "best-effort" execution.

### 4.4 MCP Formatting & Send

The MCP layer maps the internal `Order` to the exact MCP `place_order` schema, validates it, attaches the `correlation_id` as an idempotency key, and transmits. Ambiguous failures trigger status reconciliation, never blind retry.

### 4.5 Fill & PnL Feedback

Fills return via the MCP layer as `Fill` events. The state/ledger updates positions, realized/unrealized PnL, daily counters, high-water mark, and the consecutive-loss counter. These updated values are the inputs to the *next* risk evaluation — closing the deterministic control loop.

---

## 5. Safety & Compliance

### 5.1 No Trading Advice — Explicit Statement

> **This system does not generate trading advice, signals, or recommendations.** It contains no strategy logic. It only enforces user-configured risk limits and executes externally-provided signals faithfully and deterministically. All investment decisions originate outside this system and are the sole responsibility of the user.

### 5.2 User Approval Modes

| Mode | Behavior |
|------|----------|
| **paper** | No real orders. MCP writes are intercepted by a simulator (§5.3). Default and recommended for development. |
| **manual** | Every approved `Order` requires explicit human confirmation before the MCP layer transmits it. |
| **autonomous** | Approved orders are transmitted without per-order confirmation, subject to *all* risk caps and dual-enforced broker limits. Permitted only when startup verifies agent caps ≤ broker caps. |

Mode is fixed for the run (set in config). Downgrading safety mid-run is not permitted without restart.

### 5.3 Sandbox / Paper-Mode Architecture

- A `BrokerClient` interface abstracts execution. Two implementations: `McpBrokerClient` (real) and `SimulatedBrokerClient` (paper).
- In **paper** mode, `SimulatedBrokerClient` fills orders against ingested market data using deterministic, conservative fill assumptions and updates the same state/ledger path.
- The entire risk pipeline runs identically in paper and live modes — only the terminal `BrokerClient` differs. This guarantees that what is tested is what runs.

---

## 6. Technical Implementation Plan

### 6.1 Recommended Folder Structure

```
robinhood-agent/
├── docs/
│   └── DESIGN.md
├── config/
│   ├── config.example.yaml
│   └── schema.json
├── src/
│   ├── ingestion/          # data providers, normalization, staleness
│   ├── decision/           # placeholder decision engine / signal adapter
│   ├── risk/               # risk pipeline, sizing, drawdown, pause logic
│   ├── state/              # ledger, event journal, reconciliation
│   ├── mcp/                # BrokerClient interface + MCP + simulated impls
│   ├── config/             # loader + schema validation
│   ├── logging/            # structured audit logging
│   ├── core/               # domain models: Signal, Intent, Order, Fill, ...
│   └── app/                # wiring, control loop, mode/state machine
├── tests/
│   ├── unit/
│   ├── integration/
│   └── fixtures/
└── scripts/
```

### 6.2 Suggested Technologies

- **Language:** **Python** (recommended) for its `Decimal` support, typing, and data ecosystem — or Node.js/TypeScript if the team prefers.
- **Python stack:** `pydantic` (schema/validation), `Decimal` for money, `structlog` (logging), `pytest` (tests), an async runtime (`asyncio`) for I/O, `httpx`/websocket client for data feeds.
- **Config:** YAML + JSON Schema validation.
- **Persistence:** append-only journal (SQLite or flat JSONL to start; upgradeable to a proper event store).

### 6.3 Module Interfaces (illustrative)

```python
# core/models.py  (illustrative, non-strategy)
class Signal(BaseModel):
    symbol: str
    side: Literal["buy", "sell"]
    strength: float | None = None   # opaque, ignored by placeholder engine

class Intent(BaseModel):
    correlation_id: str
    symbol: str
    side: Literal["buy", "sell"]
    timestamp: datetime

class Order(BaseModel):
    correlation_id: str
    symbol: str
    side: Literal["buy", "sell"]
    notional: Decimal
    order_type: Literal["market", "limit"]
    limit_price: Decimal | None
    risk_trace: list[CheckResult]

class Rejection(BaseModel):
    correlation_id: str
    reason_code: str
    detail: str
```

```python
# mcp/broker_client.py
class BrokerClient(Protocol):
    async def get_quote(self, symbol: str) -> MarketSnapshot: ...
    async def get_positions(self) -> list[Position]: ...
    async def place_order(self, order: Order) -> OrderAck: ...
    async def get_order_status(self, order_id: str) -> OrderStatus: ...
    async def cancel_order(self, order_id: str) -> None: ...
```

```python
# risk/engine.py
class RiskEngine:
    def evaluate(self, intent: Intent, snapshot: MarketSnapshot,
                 state: AccountState, config: RiskConfig) -> Order | Rejection: ...
```

### 6.4 Error Handling & Resilience

- **Fail-closed everywhere:** exceptions in ingestion, risk, or MCP result in order rejection or a safe pause, never permissive execution.
- **Timeouts** on every external call.
- **Idempotent writes** via `correlation_id`; ambiguous write failures reconcile before any retry.
- **Startup reconciliation:** rebuild state from journal, cross-check with broker positions; mismatch → PAUSED.
- **Backpressure:** bounded queues between stages; overflow pauses ingestion rather than dropping audit records.
- **Graceful shutdown:** cancel working orders (per policy), flush journal, persist state snapshot.

### 6.5 Logging, Monitoring & Extensibility

- Structured JSON audit log (§3.5) as source of truth.
- Operational metrics: orders/min, rejection reasons histogram, current drawdown, daily notional used, data staleness, MCP latency/error rate.
- Health endpoint exposing current state (`RUNNING`/`PAUSED`/`HALTED`), mode, and cap utilization.
- Alerting hooks on PAUSED/HALTED transitions and repeated MCP errors.

---

## 7. Future Expansion

### 7.1 Multiple Brokers

The `BrokerClient` interface already abstracts execution. Adding brokers means adding new implementations behind the same interface, with per-broker cap configuration and a broker-selection/routing layer above the MCP module. The risk pipeline remains broker-agnostic.

### 7.2 Additional Risk Layers

- Per-sector / correlated-exposure caps.
- Volatility-scaled sizing (still mechanical, still non-advisory).
- Circuit breakers on market-wide conditions.
- Time-of-day exposure ramps.
- Portfolio-level VaR-style ceilings.

New layers plug into the ordered check pipeline as additional deterministic stages.

### 7.3 Dashboard / Visualization Layer

A read-only UI consuming the audit log and metrics: live state, cap utilization gauges, PnL/equity curve (virtual), rejection breakdowns, and order/fill timeline. Read-only to preserve the invariant that only the risk module authorizes execution.

### 7.4 Long-Term Maintainability

- Keep strategy strictly external — the agent's value is its stable, testable risk/execution core.
- Version the config schema and the audit-record schema.
- Contract tests for each `BrokerClient` implementation.
- High unit-test coverage on the deterministic risk pipeline (property-based tests for cap invariants).
- Treat every risk cap as a documented, tested invariant.

---

## Appendix A — Rejection Reason Codes (illustrative)

| Code | Meaning |
|------|---------|
| `PAUSED_STATE` | Agent not in RUNNING state |
| `STALE_DATA` | Quote age exceeded `max_quote_age` |
| `SYMBOL_NOT_ALLOWED` | Symbol absent from allow-list |
| `OUTSIDE_WINDOW` | Outside configured trading hours |
| `ORDER_CAP` | Exceeds `max_order_notional` |
| `POSITION_CAP` | Exceeds `max_position_pct` |
| `DAILY_CAP` | Exceeds `max_daily_notional` |
| `DRAWDOWN` | Drawdown threshold breached |
| `SIZE_BELOW_MIN` | Post-clamp size below minimum |
| `SCHEMA_INVALID` | Order failed MCP schema validation |
| `RECON_MISMATCH` | State/broker reconciliation failure |

## Appendix B — Invariants (must hold at all times)

1. No order reaches the broker without an approving `risk_trace`.
2. Executed notional per day ≤ `max_daily_notional` ≤ broker daily cap.
3. Any single order notional ≤ `max_order_notional` ≤ broker order cap.
4. In PAUSED/HALTED state, no new opening orders are transmitted.
5. All money arithmetic uses `Decimal`/integer minor units.
6. Every decision is reproducible from the audit log.
