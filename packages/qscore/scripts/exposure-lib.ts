/** Shared by exposure-scan.ts and exposure-report.ts. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const EXPOSURE_DIR = process.env.EXPOSURE_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "../.data/exposure");

export interface HoldersState {
  tokens: string[]; // lowercased, index = token id (same order as STOCK_TOKENS)
  startBlock: number; // the head when the scan began; balances are read at "latest" while scanning
  cursor: number; // the next block range to scan ends here (scanning goes down)
  supply: string[]; // totalSupply per token at the start (raw units)
  /** "<tokenId>:<holder>" → raw balance when it was read (decimal string; "0" is kept so it isn't re-read). */
  balances: Record<string, string>;
  logs: number;
  requests: number;
  done: boolean;
  updatedAt: string;
  /** Where holder addresses came from besides the log scan, e.g. "blockscout-pro". */
  sources?: string[];
}

/** Only one script may write holders.json at a time. */
export function lockExposureDir(): void {
  mkdirSync(EXPOSURE_DIR, { recursive: true });
  const lock = join(EXPOSURE_DIR, "lock");
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, "utf8"));
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {}
    if (alive && pid !== process.pid) throw new Error(`another exposure script is running (pid ${pid}); stop it first`);
  }
  writeFileSync(lock, String(process.pid));
  process.on("exit", () => rmSync(lock, { force: true }));
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(130));
}

/** Share of each token's supply held by the holders found so far. */
export function coverage(s: HoldersState): number[] {
  const found = s.tokens.map(() => 0n);
  for (const [k, v] of Object.entries(s.balances)) found[Number(k.slice(0, k.indexOf(":")))]! += BigInt(v);
  return found.map((f, i) => {
    const sup = BigInt(s.supply[i]!);
    return sup === 0n ? 1 : Number((f * 1_000_000n) / sup) / 1_000_000;
  });
}
