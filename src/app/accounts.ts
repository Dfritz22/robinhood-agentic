/**
 * Agentic-account resolution. Trades may only be PLACED in a funded account
 * flagged agentic_allowed=true (docs/DESIGN.md; Robinhood tool contract). This
 * resolves that account_number from get_accounts, failing closed when the
 * account is absent, ambiguous, or the payload is unrecognized.
 */

import type { BrokerClient } from "../mcp/brokerClient.js";

export interface AgenticAccount {
  accountNumber: string;
  optionLevel?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Extract the account array from the various shapes get_accounts may return. */
function accountList(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) return data.filter((x): x is Record<string, unknown> => !!asRecord(x));
  const rec = asRecord(data);
  if (!rec) return [];
  const candidate = rec.accounts ?? rec.results ?? rec.data;
  if (Array.isArray(candidate)) {
    return candidate.filter((x): x is Record<string, unknown> => !!asRecord(x));
  }
  return [];
}

function isAgentic(account: Record<string, unknown>): boolean {
  return account.agentic_allowed === true || account.agenticAllowed === true;
}

function accountNumberOf(account: Record<string, unknown>): string | undefined {
  const value = account.account_number ?? account.accountNumber;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionLevelOf(account: Record<string, unknown>): string | undefined {
  const value = account.option_level ?? account.optionLevel;
  return typeof value === "string" ? value : undefined;
}

/** Parse get_accounts payload into the single agentic account (fail-closed). */
export function parseAgenticAccount(data: unknown): AgenticAccount {
  const accounts = accountList(data);
  const valid: AgenticAccount[] = [];
  for (const account of accounts) {
    if (!isAgentic(account)) continue;
    const accountNumber = accountNumberOf(account);
    if (accountNumber === undefined) continue;
    valid.push({ accountNumber, optionLevel: optionLevelOf(account) });
  }

  if (valid.length === 0) {
    throw new Error(
      "no agentic_allowed account found — create/fund an Agentic Account in the Robinhood app",
    );
  }
  if (valid.length > 1) {
    throw new Error(
      `multiple agentic accounts found (${valid.map((a) => a.accountNumber).join(", ")}); set the account explicitly`,
    );
  }
  return valid[0]!;
}

/** Resolve the agentic account_number via the broker's get_accounts. */
export async function resolveAgenticAccount(broker: BrokerClient): Promise<AgenticAccount> {
  const result = await broker.getAccounts();
  if (result.isError) throw new Error("get_accounts returned an error");
  return parseAgenticAccount(result.data);
}
