import { CONTRACTS_TESTNET_V0 } from "./known";

export interface IndexerConfig {
  rpcUrl: string;
  chainId: number;
  pool: `0x${string}`;
  deployBlock: bigint;
  port: number;
  pollMs: number;
  logChunk: bigint;
  /** Stay this many blocks behind head, so a lagging load-balanced RPC node rarely serves a short range. */
  confirmations: bigint;
  dataDir: string;
  allowedOrigin: string;
}

export function loadConfig(env: NodeJS.ProcessEnv, defaultDataDir: string): IndexerConfig {
  const chainId = Number(env.INDEXER_CHAIN_ID ?? 46630);
  if (chainId !== 46630) throw new Error("this indexer build is testnet-only (INDEXER_CHAIN_ID=46630)");
  const pool = (env.INDEXER_POOL ?? env.SHORPROOF_POOL_TESTNET ?? CONTRACTS_TESTNET_V0.pool).toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(pool)) throw new Error(`bad pool address: ${pool}`);
  const knownBlock = pool === CONTRACTS_TESTNET_V0.pool ? CONTRACTS_TESTNET_V0.deployBlock : undefined;
  const deployBlock = env.INDEXER_DEPLOY_BLOCK ? BigInt(env.INDEXER_DEPLOY_BLOCK) : knownBlock;
  if (deployBlock == null) throw new Error("set INDEXER_DEPLOY_BLOCK for a pool other than Pool v0");
  return {
    rpcUrl: env.INDEXER_RPC_URL ?? env.ROBINHOOD_TESTNET_RPC_URL ?? "https://rpc.testnet.chain.robinhood.com",
    chainId,
    pool: pool as `0x${string}`,
    deployBlock,
    port: Number(env.INDEXER_PORT ?? 8788),
    pollMs: Number(env.INDEXER_POLL_MS ?? 3000),
    logChunk: BigInt(env.INDEXER_LOG_CHUNK ?? 25_000),
    confirmations: BigInt(env.INDEXER_CONFIRMATIONS ?? 8),
    dataDir: env.INDEXER_DATA_DIR ?? defaultDataDir,
    allowedOrigin: env.INDEXER_ALLOWED_ORIGIN ?? "*",
  };
}
