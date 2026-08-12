/**
 * Read-only probe: resolve a liquid ATM SPY option and fetch its intraday
 * historical bars, so the option backtest is grounded in the REAL
 * get_option_chains -> get_option_instruments -> get_option_historicals shapes.
 *
 * NOTE: historicals return TRADED OHLC bars (open/high/low/close), NOT bid/ask.
 * This probe reports how many bars are real vs `interpolated` (synthesized gap
 * fills) so we know whether an option is liquid enough to backtest honestly.
 *
 * Issues no trades. Run: npx tsx src/diagOptionHistoricals.ts
 */

import { connectRobinhood } from "./mcp/connection.js";

function unwrap(payload: unknown): unknown {
  const p = payload as Record<string, unknown> | null;
  if (p && typeof p === "object" && !Array.isArray(p) && "data" in p && "guide" in p) return p.data;
  return payload;
}

async function call(client: Awaited<ReturnType<typeof connectRobinhood>>["client"], name: string, args: Record<string, unknown>): Promise<unknown> {
  const res = (await client.callTool({ name, arguments: args })) as {
    structuredContent?: unknown;
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  let data: unknown = res.structuredContent;
  if (data === undefined) {
    const text = res.content?.find((c) => c.type === "text")?.text;
    data = text ? JSON.parse(text) : null;
  }
  if (res.isError) console.warn(`  (${name} returned isError)`);
  return unwrap(data);
}

function asArray(obj: unknown, key: string): Record<string, unknown>[] {
  const rec = obj as Record<string, unknown> | null;
  const v = rec?.[key];
  return Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
}

async function main(): Promise<void> {
  const conn = await connectRobinhood({});
  try {
    const client = conn.client;

    // 1) Chains -> expiration dates for SPY.
    console.log("1) get_option_chains SPY");
    const chains = await call(client, "get_option_chains", { underlying_symbol: "SPY" });
    const chainList = asArray(chains, "chains").length ? asArray(chains, "chains") : asArray(chains, "results");
    const spyChain = chainList.find((c) => c.symbol === "SPY") ?? chainList[0];
    console.log("   chain keys:", spyChain ? Object.keys(spyChain) : "(none)");
    const expirations = (spyChain?.expiration_dates as string[] | undefined) ?? [];
    console.log(`   chain_id=${spyChain?.id} symbol=${spyChain?.symbol} #expirations=${expirations.length}`);
    console.log("   first expirations:", expirations.slice(0, 6));

    // Pick the nearest expiration at least ~5 days out (avoid 0DTE noise for a first look).
    const today = new Date();
    const target = expirations.find((d) => (Date.parse(d + "T00:00:00Z") - today.getTime()) / 86400000 >= 5) ?? expirations[0];
    console.log(`   -> target expiration: ${target}`);

    // 2) Instruments near ATM (SPY ~772). Grab a small window of strikes.
    console.log("\n2) get_option_instruments SPY calls @", target);
    const instr = await call(client, "get_option_instruments", {
      chain_symbol: "SPY",
      expiration_dates: target,
      type: "call",
      state: "active",
    });
    const contracts = asArray(instr, "instruments").length ? asArray(instr, "instruments") : asArray(instr, "results");
    console.log(`   #contracts=${contracts.length}`);
    if (contracts[0]) console.log("   contract keys:", Object.keys(contracts[0]));
    // Choose the strike nearest 772.
    const atm = contracts
      .map((c) => ({ c, strike: Number(c.strike_price) }))
      .filter((x) => Number.isFinite(x.strike))
      .sort((a, b) => Math.abs(a.strike - 772) - Math.abs(b.strike - 772))[0]?.c;
    console.log(`   ATM pick: id=${atm?.id} strike=${atm?.strike_price} type=${atm?.type} exp=${atm?.expiration_date}`);
    if (!atm?.id) {
      console.log("   no ATM contract resolved; aborting historicals.");
      return;
    }

    // 3) Historicals for that contract (intraday, last ~5 days).
    console.log("\n3) get_option_historicals for the ATM contract (5minute, last 5d)");
    const start = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
    const hist = await call(client, "get_option_historicals", {
      instrument_ids: [atm.id],
      start_time: start,
      interval: "5minute",
      bounds: "regular",
    });
    console.log("   historicals top-level keys:", Object.keys((hist as Record<string, unknown>) ?? {}));
    const rec = hist as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec ?? {})) {
      if (Array.isArray(v)) {
        const first = v[0] as Record<string, unknown>;
        console.log(`   array "${k}" len=${v.length}; first element keys:`, first ? Object.keys(first) : "(none)");
        for (const [k2, v2] of Object.entries(first ?? {})) {
          if (Array.isArray(v2)) {
            const bars = v2 as Record<string, unknown>[];
            const interp = bars.filter((b) => b.interpolated === true).length;
            console.log(`     nested bars "${k2}" len=${bars.length} (interpolated=${interp}, real=${bars.length - interp})`);
            console.log("     first 3 bars:", JSON.stringify(bars.slice(0, 3), null, 2));
          }
        }
      }
    }
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error("option historicals probe failed:", err);
  process.exitCode = 1;
});
