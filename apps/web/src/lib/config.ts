import { CURRENT_TESTNET_POOL, POOL_V1_TESTNET, POOL_V2_TESTNET, POOL_V3_TESTNET, type PoolDeployment, robinhoodTestnet } from "@shorproof/chain";
import { decodeRoute, type KeyScope } from "@shorproof/sdk";
import { type Address, createPublicClient, type Hex, http } from "viem";
import circuits from "../prover/circuits.json";

/**
 * Build-time configuration (Vite inlines VITE_* variables). Testnet only: the app refuses to
 * start against any other chain until there is a reviewed mainnet deployment.
 *
 * VITE_POOL picks a pool version other than CURRENT_TESTNET_POOL (local forks, rollout testing).
 * A user can also switch, at runtime, to another pool this build's circuits serve (switchPool):
 * a Pool v3 build also runs on Pool v2, so notes left there stay reachable.
 */
const POOLS: Record<string, PoolDeployment> = { v1: POOL_V1_TESTNET, v2: POOL_V2_TESTNET, v3: POOL_V3_TESTNET };
const built: string = import.meta.env.VITE_POOL || CURRENT_TESTNET_POOL.version;
if (!POOLS[built]) throw new Error(`unknown VITE_POOL ${built}`);

// The circuits in public/circuits/ must be the ones each pool's verifiers check (scripts/sync-circuit.mjs).
const meta = circuits as { pool: string; alsoServes?: string[] };
/** Pools this build can run on, the one it was built for first. */
export const POOL_CHOICES: string[] = [built, ...[meta.pool, ...(meta.alsoServes ?? [])].filter((v) => v !== built && POOLS[v])];
if (![meta.pool, ...(meta.alsoServes ?? [])].includes(built)) {
  throw new Error(`this build's circuits are for pool ${meta.pool}, but it targets pool ${built}`);
}

const POOL_CHOICE_KEY = "shorproof:pool";
function storedChoice(): string | null {
  try {
    const v = localStorage.getItem(POOL_CHOICE_KEY);
    return v && POOL_CHOICES.includes(v) ? v : null;
  } catch {
    return null; // no localStorage (tests, locked-down browsers)
  }
}

export const DEPLOYMENT: PoolDeployment = POOLS[storedChoice() ?? built]!;
/** True when the user switched away from the pool this build is for. */
export const ON_OTHER_POOL = DEPLOYMENT.version !== built;

/** Switch pools: each has its own keys, so the app reloads and asks to unlock again. */
export function switchPool(version: string): void {
  if (!POOL_CHOICES.includes(version)) throw new Error(`this build can't run on pool ${version}`);
  if (version === built) localStorage.removeItem(POOL_CHOICE_KEY);
  else localStorage.setItem(POOL_CHOICE_KEY, version);
  location.reload();
}

export const CHAIN = robinhoodTestnet;
export const NETWORK = "testnet" as const;
/** The pool the wallet's keys and addresses belong to: switching DEPLOYMENT switches keys with it. */
export const KEY_SCOPE: KeyScope = { network: NETWORK, pool: DEPLOYMENT.pool };

if (DEPLOYMENT.chainId !== CHAIN.id) throw new Error("deployment and chain disagree");

export const RPC_URL: string = import.meta.env.VITE_RPC_URL || CHAIN.rpcUrls.default.http[0]!;
/** Relayer base URL. Without one, private sends and withdrawals are submitted by your own wallet. */
export const RELAYER_URL: string | undefined = import.meta.env.VITE_RELAYER_URL || undefined;
/**
 * Indexer base URL (services/indexer) for this pool. With one, the wallet downloads every leaf and
 * nullifier from it, checks the root with the Pool, and reads only the newest blocks over the
 * RPC. On any indexer failure it falls back to reading all Pool events over the RPC. Without one,
 * it always reads Pool events.
 *
 * VITE_INDEXER_URL is either one URL, for the pool this build is for, or one per pool:
 * "v3=https://…,v2=https://…" (each indexer follows a single pool).
 */
export const INDEXER_URL: string | undefined = indexerFor(import.meta.env.VITE_INDEXER_URL, DEPLOYMENT.version);

function indexerFor(raw: string | undefined, version: string): string | undefined {
  if (!raw?.trim()) return undefined;
  if (!/^v\d+=/.test(raw.trim())) return version === built ? raw.trim() : undefined;
  for (const part of raw.split(",")) {
    const i = part.indexOf("=");
    if (part.slice(0, i).trim() === version) return part.slice(i + 1).trim() || undefined;
  }
  return undefined;
}
export const EXPLORER = CHAIN.blockExplorers.default.url;

export const publicClient = createPublicClient({ chain: CHAIN, transport: http(RPC_URL, { retryCount: 3 }) });

export type AssetMeta = PoolDeployment["assets"][number];

export const assetByAddress = (addr: string): AssetMeta | undefined =>
  DEPLOYMENT.assets.find((a) => a.address.toLowerCase() === addr.toLowerCase());

/** A tradeable pair: one allowlisted Uniswap v4 route between two listed assets. */
export interface SwapPair {
  route: Hex;
  a: AssetMeta;
  b: AssetMeta;
}

/** The pairs this pool can swap privately (Pool v2+), and on Pool v3 place batch orders on. Empty on pools without swaps. */
export const SWAP_PAIRS: SwapPair[] = (DEPLOYMENT.swap?.routes ?? []).flatMap((route) => {
  const key = decodeRoute(route);
  const a = assetByAddress(key.currency0);
  const b = assetByAddress(key.currency1);
  return a && b ? [{ route, a, b }] : [];
});

/** The route between two assets, if this pool has one. */
export function pairFor(sell: Address, buy: Address): SwapPair | undefined {
  const s = sell.toLowerCase();
  const t = buy.toLowerCase();
  return SWAP_PAIRS.find((p) => {
    const x = p.a.address.toLowerCase();
    const y = p.b.address.toLowerCase();
    return (x === s && y === t) || (x === t && y === s);
  });
}
