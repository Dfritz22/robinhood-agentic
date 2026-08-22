/**
 * One-shot OAuth refresh (READ-ONLY, no orders). Run this on a machine WITH a
 * browser to mint/refresh the token store (.rh-auth.json), then scp that file
 * to the headless miner. Robinhood refresh tokens have a ~7-day hard expiry, so
 * the unattended droplet cannot self-heal an expired token — re-run this
 * roughly weekly and copy the fresh token over.
 */

import { connectRobinhood } from "../mcp/connection.js";

async function main(): Promise<void> {
  const conn = await connectRobinhood({});
  console.log("Auth OK — .rh-auth.json is fresh. You can scp it to the droplet now.");
  await conn.close();
}

main().catch((err) => {
  console.error("auth failed:", err);
  process.exitCode = 1;
});
