/**
 * Quantum Exposure Report, step 1 (fast path): holder lists from Blockscout's PRO API.
 *
 *   BLOCKSCOUT_API_KEY=proapi_… pnpm --filter @shorproof/qscore exposure:holders
 *   (or put BLOCKSCOUT_API_KEY in the repo's .env; free keys at dev.blockscout.com)
 *
 * For each priced stock token, pages /tokens/{address}/holders (sorted by balance) until the listed
 * balances reach COVERAGE of totalSupply, then reads every listed holder's balance on-chain through
 * Multicall3 and merges the pairs into the same holders.json the log scan writes. The chain is the
 * source of truth: Blockscout only says where to look. Coverage in the report is computed from the
 * on-chain balances, so a stale or incomplete index shows up as lower coverage, not as wrong numbers.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, http, type Address, type PublicClient } from "viem";
import { STOCK_TOKENS, robinhood, stockTokenAbi } from "@shorproof/chain";
import { EXPOSURE_DIR as OUT, coverage, lockExposureDir, type HoldersState } from "./exposure-lib";

const envFile = join(dirname(fileURLToPath(import.meta.url)), "../../../.env");
if (!process.env.BLOCKSCOUT_API_KEY && existsSync(envFile)) process.loadEnvFile(envFile);
const KEY = process.env.BLOCKSCOUT_API_KEY;
const API = "https://api.blockscout.com/4663/api/v2";
const COVERAGE = Number(process.env.EXPOSURE_COVERAGE ?? "0.995");
const MAX_PAGES = Number(process.env.EXPOSURE_MAX_PAGES ?? "400"); // per token, 50 holders a page
const STATE = join(OUT, "holders.json");

const client = createPublicClient({ chain: robinhood, transport: http(process.env.ROBINHOOD_RPC_URL, { timeout: 60_000, retryCount: 6, retryDelay: 2_000 }) }) as PublicClient;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (msg: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${msg}`);

let lastCall = 0;
async function api<T>(path: string, query: Record<string, string> = {}): Promise<T> {
  const url = `${API}${path}${Object.keys(query).length ? "?" + new URLSearchParams(query) : ""}`;
  for (let attempt = 0; ; attempt++) {
    const wait = lastCall + 250 - Date.now(); // ≤ 4 requests a second (free tier allows 5)
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    const res = await fetch(url, { headers: { authorization: `Bearer ${KEY}`, accept: "application/json" }, signal: AbortSignal.timeout(60_000) }).catch((e: Error) => e);
    if (res instanceof Error || res.status === 429 || res.status >= 500) {
      if (attempt >= 6) throw new Error(`Blockscout ${path}: ${res instanceof Error ? res.message : res.status}`);
      await sleep(2_000 * 2 ** attempt);
      continue;
    }
    if (!res.ok) throw new Error(`Blockscout ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  }
}

type HoldersPage = { items: { address: { hash: string }; value: string }[]; next_page_params: Record<string, string | number> | null };

async function main() {
  lockExposureDir();
  if (!KEY) throw new Error("set BLOCKSCOUT_API_KEY (free key at dev.blockscout.com), in the environment or the repo's .env");
  const tokens = STOCK_TOKENS.map((t) => t.address.toLowerCase());
  const head = Number(await client.getBlockNumber());
  const totalSupplyAbi = [{ type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }] as const;
  const supply = (
    await client.multicall({ contracts: STOCK_TOKENS.map((t) => ({ address: t.address, abi: totalSupplyAbi, functionName: "totalSupply" }) as const), allowFailure: true })
  ).map((r) => (r.status === "success" ? (r.result as bigint) : 0n));

  const s: HoldersState = existsSync(STATE)
    ? (JSON.parse(readFileSync(STATE, "utf8")) as HoldersState)
    : { tokens, startBlock: head, cursor: head, supply: supply.map(String), balances: {}, logs: 0, requests: 0, done: false, updatedAt: "" };
  if (s.tokens.join() !== tokens.join()) throw new Error("token list changed since the last scan; move .data/exposure aside and start over");
  s.sources = [...new Set([...(s.sources ?? []), "blockscout-pro"])];

  for (const [i, t] of STOCK_TOKENS.entries()) {
    if (!t.feed || supply[i] === 0n) continue;
    if (coverage(s)[i]! >= COVERAGE) continue;
    const found: string[] = [];
    let listed = 0n;
    let params: Record<string, string> = { items_count: "50" };
    let pages = 0;
    while (pages < MAX_PAGES) {
      const page = await api<HoldersPage>(`/tokens/${t.address}/holders`, params);
      pages++;
      for (const h of page.items) {
        found.push(h.address.hash.toLowerCase());
        listed += BigInt(h.value);
      }
      if (!page.next_page_params || listed * 1000n >= supply[i]! * BigInt(Math.round(COVERAGE * 1000))) break;
      params = Object.fromEntries(Object.entries(page.next_page_params).map(([k, v]) => [k, String(v)]));
    }
    // On-chain balances for every listed holder (the index only says where to look).
    const pairs = found.filter((a) => !(`${i}:${a}` in s.balances));
    for (let k = 0; k < pairs.length; k += 500) {
      const slice = pairs.slice(k, k + 500);
      const res = await client.multicall({
        contracts: slice.map((a) => ({ address: t.address, abi: stockTokenAbi, functionName: "balanceOf", args: [a as Address] }) as const),
        allowFailure: true,
        batchSize: 0,
      });
      slice.forEach((a, j) => (s.balances[`${i}:${a}`] = res[j]!.status === "success" ? String(res[j]!.result) : "0"));
    }
    const c = coverage(s)[i]!;
    log(`${t.symbol.padEnd(6)} ${found.length} holders listed over ${pages} pages, on-chain coverage ${(c * 100).toFixed(2)}%`);
    save(s);
  }
  const pc = STOCK_TOKENS.map((t, i) => ({ t, c: coverage(s)[i]! })).filter((x, i) => x.t.feed && supply[i]! > 0n);
  s.done = pc.every((x) => x.c >= Math.min(COVERAGE, 0.99));
  save(s);
  log(`done: ${pc.filter((x) => x.c >= 0.99).length}/${pc.length} priced tokens at ≥99% on-chain coverage; lowest ${pc.sort((a, b) => a.c - b.c).slice(0, 3).map((x) => `${x.t.symbol} ${(x.c * 100).toFixed(1)}%`).join(", ")}`);
}

function save(s: HoldersState): void {
  mkdirSync(OUT, { recursive: true });
  s.updatedAt = new Date().toISOString();
  writeFileSync(STATE + ".tmp", JSON.stringify(s));
  renameSync(STATE + ".tmp", STATE);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
