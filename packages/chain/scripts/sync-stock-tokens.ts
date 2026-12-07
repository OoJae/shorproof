/**
 * Sync the canonical Robinhood Stock Token list for mainnet (4663) and verify it on-chain.
 *
 *   source of truth : GET https://api.robinhood.com/rhj/assets  (Robinhood's asset registry)
 *   on-chain checks : EIP-1967 beacon slot == STOCK_TOKEN_BEACON, uiMultiplier() callable, symbol() matches
 *   prices          : Chainlink feed directory for robinhood-mainnet (24/7 feed preferred)
 *
 * Any token failing a check is dropped and reported — we never trust a ticker alone
 * (ticker squatting is rampant on this chain).
 *
 * Usage: pnpm sync:stocks
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, getAddress, http, type Address } from "viem";
import { robinhood, EIP1967_BEACON_SLOT, STOCK_TOKEN_BEACON } from "../src/networks";
import { stockTokenAbi } from "../src/abis";

const ASSETS_API = "https://api.robinhood.com/rhj/assets";
const FEEDS_API = "https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json";
const OUT = join(dirname(fileURLToPath(import.meta.url)), "../src/data/stock-tokens.mainnet.json");

interface RhAsset {
  tokenSymbol: string;
  tokenName: string;
  status: string;
  tokenDecimals: number;
  deployments: { contractAddress: string; chainId: number }[];
}
interface ClFeed {
  name: string;
  proxyAddress: string | null;
  decimals: number;
  docs?: { baseAsset?: string; attributeType?: string; assetClass?: string };
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return (await res.json()) as T;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]!);
      }
    }),
  );
  return out;
}

async function main() {
  const rpc = process.env.ROBINHOOD_RPC_URL ?? robinhood.rpcUrls.default.http[0];
  const client = createPublicClient({ chain: robinhood, transport: http(rpc, { batch: true }) });

  const { assets } = await getJson<{ assets: RhAsset[] }>(ASSETS_API);
  const candidates = assets
    .filter((a) => a.status === "ASSET_STATUS_ACTIVE")
    .flatMap((a) =>
      a.deployments
        .filter((d) => d.chainId === robinhood.id)
        .map((d) => ({ symbol: a.tokenSymbol, name: a.tokenName, decimals: a.tokenDecimals, address: getAddress(d.contractAddress) })),
    );
  console.log(`registry: ${candidates.length} active mainnet deployments`);

  // 1) beacon slot check (not multicall-able; bounded concurrency)
  const beaconOk = await mapLimit(candidates, 8, async (c) => {
    const slot = await client.getStorageAt({ address: c.address, slot: EIP1967_BEACON_SLOT });
    return !!slot && slot.toLowerCase().endsWith(STOCK_TOKEN_BEACON.slice(2).toLowerCase());
  });

  // 2) uiMultiplier + symbol via multicall
  const calls = candidates.flatMap((c) => [
    { address: c.address, abi: stockTokenAbi, functionName: "uiMultiplier" } as const,
    { address: c.address, abi: stockTokenAbi, functionName: "symbol" } as const,
  ]);
  const res = await client.multicall({ contracts: calls, allowFailure: true });

  // 3) Chainlink feeds, keyed by base asset; prefer the 24/7 feed
  const feeds = await getJson<ClFeed[]>(FEEDS_API);
  const feedBySymbol = new Map<string, { address: Address; name: string; decimals: number }>();
  for (const f of feeds) {
    const base = f.docs?.baseAsset;
    if (!base || !f.proxyAddress || !f.name.startsWith("Robinhood")) continue;
    const is247 = f.docs?.attributeType === "247CustomPrice";
    const existing = feedBySymbol.get(base);
    if (!existing || is247) feedBySymbol.set(base, { address: getAddress(f.proxyAddress), name: f.name, decimals: f.decimals });
  }

  const tokens: unknown[] = [];
  const rejected: string[] = [];
  candidates.forEach((c, i) => {
    const mult = res[2 * i];
    const sym = res[2 * i + 1];
    const symOk = sym?.status === "success" && sym.result === c.symbol;
    const multOk = mult?.status === "success";
    if (!beaconOk[i] || !multOk || !symOk) {
      rejected.push(`${c.symbol} ${c.address} beacon=${beaconOk[i]} uiMultiplier=${multOk} symbol=${symOk}`);
      return;
    }
    tokens.push({ symbol: c.symbol, name: c.name, address: c.address, decimals: c.decimals, feed: feedBySymbol.get(c.symbol) ?? null });
  });

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(
    OUT,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        chainId: robinhood.id,
        source: ASSETS_API,
        beacon: STOCK_TOKEN_BEACON,
        tokens: (tokens as { symbol: string }[]).sort((a, b) => a.symbol.localeCompare(b.symbol)),
      },
      null,
      2,
    ) + "\n",
  );
  const priced = (tokens as { feed: unknown }[]).filter((t) => t.feed).length;
  console.log(`verified: ${tokens.length}  priced via Chainlink: ${priced}  rejected: ${rejected.length}`);
  for (const r of rejected) console.log(`  REJECTED ${r}`);
  console.log(`wrote ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
