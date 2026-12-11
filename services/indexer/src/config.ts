import { CURRENT_TESTNET_POOL } from "@shorproof/chain";
import { KNOWN_POOLS, POOL_VERSIONS, type PoolVersion } from "./known";

export interface IndexerConfig {
  rpcUrl: string;
  chainId: number;
  pool: `0x${string}`;
  poolVersion: PoolVersion;
  /** Pool v3 (BatchPool): also follow OrderPlaced and BatchSettled. */
  batch: boolean;
  deployBlock: bigint;
  port: number;
  pollMs: number;
  logChunk: bigint;
  /** Stay this many blocks behind head, so a lagging load-balanced RPC node rarely serves a short range. */
  confirmations: bigint;
  dataDir: string;
  /** Sent as Access-Control-Allow-Origin: "*" or one origin, e.g. https://app.shorproof.dev. */
  allowedOrigin: string;
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min} (got ${raw})`);
  return n;
}

function block(name: string, raw: string): bigint {
  if (!/^\d+$/.test(raw.trim())) throw new Error(`${name} must be a block number (got ${raw})`);
  return BigInt(raw.trim());
}

/**
 * Everything comes from the environment:
 *   INDEXER_POOL           pool address (default: the wallet's pool, CURRENT_TESTNET_POOL)
 *   INDEXER_POOL_VERSION   v0 | v1 | v2 | v3; needed only for a pool this build doesn't know
 *   INDEXER_DEPLOY_BLOCK   the pool's deploy block; needed only for a pool this build doesn't know
 *   INDEXER_RPC_URL, INDEXER_PORT, INDEXER_POLL_MS, INDEXER_LOG_CHUNK, INDEXER_CONFIRMATIONS,
 *   INDEXER_DATA_DIR, INDEXER_ALLOWED_ORIGIN
 */
export function loadConfig(env: NodeJS.ProcessEnv, defaultDataDir: string): IndexerConfig {
  const chainId = int(env, "INDEXER_CHAIN_ID", 46630, 1);
  if (chainId !== 46630) throw new Error("this indexer build is testnet-only (INDEXER_CHAIN_ID=46630)");
  const pool = (env.INDEXER_POOL?.trim() || env.SHORPROOF_POOL_TESTNET?.trim() || CURRENT_TESTNET_POOL.pool).toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(pool)) throw new Error(`bad pool address: ${pool}`);
  const known = KNOWN_POOLS.find((k) => k.pool === pool);

  const v = env.INDEXER_POOL_VERSION?.trim() || undefined;
  if (v !== undefined && !(POOL_VERSIONS as readonly string[]).includes(v)) {
    throw new Error(`INDEXER_POOL_VERSION must be one of ${POOL_VERSIONS.join(", ")} (got ${v})`);
  }
  if (known && v !== undefined && v !== known.version) {
    throw new Error(`pool ${pool} is Pool ${known.version}, but INDEXER_POOL_VERSION=${v}`);
  }
  const poolVersion = (v as PoolVersion | undefined) ?? known?.version;
  if (!poolVersion) throw new Error("set INDEXER_POOL_VERSION (v0, v1, v2 or v3) for a pool this build doesn't know");

  const deployBlock = env.INDEXER_DEPLOY_BLOCK?.trim() ? block("INDEXER_DEPLOY_BLOCK", env.INDEXER_DEPLOY_BLOCK) : known?.deployBlock;
  if (deployBlock == null) throw new Error("set INDEXER_DEPLOY_BLOCK for a pool this build doesn't know");

  const allowedOrigin = env.INDEXER_ALLOWED_ORIGIN?.trim() || "*";
  if (allowedOrigin !== "*") {
    let ok = false;
    try {
      ok = new URL(allowedOrigin).origin === allowedOrigin;
    } catch {
      /* not a URL */
    }
    if (!ok) throw new Error(`INDEXER_ALLOWED_ORIGIN must be "*" or an origin like https://app.shorproof.dev (got ${allowedOrigin})`);
  }

  return {
    rpcUrl: env.INDEXER_RPC_URL?.trim() || env.ROBINHOOD_TESTNET_RPC_URL?.trim() || "https://rpc.testnet.chain.robinhood.com",
    chainId,
    pool: pool as `0x${string}`,
    poolVersion,
    batch: poolVersion === "v3",
    deployBlock,
    port: int(env, "INDEXER_PORT", 8788, 0),
    pollMs: int(env, "INDEXER_POLL_MS", 3000, 100),
    logChunk: BigInt(int(env, "INDEXER_LOG_CHUNK", 25_000, 1)),
    confirmations: BigInt(int(env, "INDEXER_CONFIRMATIONS", 8, 0)),
    dataDir: env.INDEXER_DATA_DIR?.trim() || defaultDataDir,
    allowedOrigin,
  };
}
