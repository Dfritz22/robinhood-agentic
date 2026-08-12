/**
 * Mean-reversion scalper signal (pure + deterministic).
 *
 * Encodes the user's thesis: the crowd rides momentum and gets faded, so instead
 * we FADE a stretched short-term move and take a SMALL profit, exiting fast. The
 * signal fires when price is stretched away from its short lookback mean by more
 * than `entryThresholdBps`: a stretch DOWN => long (buy the dip for the bounce),
 * a stretch UP => short (fade the pop). Exits (small take-profit, tight hard
 * stop, time stop) live in the backtester/executor — the tight stop is the whole
 * edge of a small-profit approach, so it is never optional.
 *
 * All price math is integer cents (bigint); no floats. This module only decides
 * ENTRY direction; it never sizes, places, or holds state.
 */

export type Direction = "long" | "short";

export interface ScalperConfig {
  /** Bars used for the reference mean. */
  lookback: number;
  /** How stretched from the mean (bps) before we fade it. */
  entryThresholdBps: bigint;
  /** Small profit target (bps in favor). */
  takeProfitBps: bigint;
  /** Tight hard stop (bps against) — the survival mechanism. */
  stopLossBps: bigint;
  /** Time stop: force-exit after this many bars regardless. */
  maxHoldBars: number;
  /** Also fade up-moves by shorting (else long-only dip-buying). */
  allowShort: boolean;
}

export interface EntrySignal {
  direction: Direction;
  /** Signed deviation of the current close from the mean, in bps. */
  deviationBps: bigint;
}

/** Simple integer-cents mean (round half-up on the final divide). */
function meanCents(values: bigint[]): bigint {
  const sum = values.reduce((a, b) => a + b, 0n);
  const n = BigInt(values.length);
  const half = n / 2n;
  return (sum + half) / n;
}

/**
 * Decide whether to fade the current bar. `closes` are recent close prices in
 * cents, oldest-first, with the LAST element being the current bar. Returns an
 * entry signal or null when price is not stretched enough (or short is disabled).
 */
export function meanReversionSignal(closes: bigint[], config: ScalperConfig): EntrySignal | null {
  if (closes.length < config.lookback) return null;
  const window = closes.slice(closes.length - config.lookback);
  const mean = meanCents(window);
  if (mean <= 0n) return null;

  const current = closes[closes.length - 1]!;
  const deviationBps = ((current - mean) * 10000n) / mean;

  if (deviationBps <= -config.entryThresholdBps) {
    return { direction: "long", deviationBps };
  }
  if (config.allowShort && deviationBps >= config.entryThresholdBps) {
    return { direction: "short", deviationBps };
  }
  return null;
}
