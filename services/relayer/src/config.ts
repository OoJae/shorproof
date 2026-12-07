import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Hex } from "@shorproof/sdk";

export interface RelayerConfig {
  privateKey: Hex;
  rpcUrl: string;
  chainId: number;
  /** Default pool: requests without `pool` go here. */
  pool: Hex;
  /** Every pool served (the default first). */
  pools: Hex[];
  port: number;
  /** token (lowercase) -> min fee in raw units */
  minFees: Record<string, bigint>;
  defaultMinFee: bigint;
  minDeadlineSeconds: number;
  maxQueued: number;
  minEthBalanceWei: bigint;
  allowedOrigin: string;
  /** The batch solver (Pool v3); absent unless RELAYER_SOLVER_SEED and RELAYER_BATCH_POOLS are set. */
  solver?: SolverConfig;
}

export interface SolverConfig {
  /** 32-byte seed of the X-Wing key that order openings are sealed to. Secret. */
  kemSeed: Uint8Array;
  /** BatchPool addresses this relayer places orders in and settles (each also in `pools`). */
  pools: Hex[];
  /** V4Quoter-compatible quoter for the AMM residual. */
  quoter: Hex;
  /** Sealed openings, persisted (never decrypted on disk). */
  dataDir: string;
  /** Settle this long after a window closes (block timestamps lag a little). */
  settleDelaySeconds: number;
  /** Seconds between solver passes. */
  tickSeconds: number;
  /** Compiled circuits/batch (nargo JSON), checked against its pinned hash. */
  batchCircuit: string;
}

const need = (env: NodeJS.ProcessEnv, k: string): string => {
  const v = env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};

export function loadConfig(env: NodeJS.ProcessEnv): RelayerConfig {
  const chainId = Number(env.RELAYER_CHAIN_ID ?? 46630);
  if (chainId !== 46630) throw new Error("this relayer build is testnet-only (RELAYER_CHAIN_ID=46630)");
  const minFees: Record<string, bigint> = {};
  for (const [k, v] of Object.entries(JSON.parse(env.RELAYER_MIN_FEES ?? "{}") as Record<string, string>)) {
    minFees[k.toLowerCase()] = BigInt(v);
  }
  const addr = (v: string, what: string): Hex => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`${what}: not an address`);
    return v.toLowerCase() as Hex;
  };
  const pool = addr(need(env, "SHORPROOF_POOL_TESTNET"), "SHORPROOF_POOL_TESTNET");
  const extra = [...(env.RELAYER_EXTRA_POOLS ?? "").split(","), ...(env.RELAYER_BATCH_POOLS ?? "").split(",")]
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => addr(x, "RELAYER_EXTRA_POOLS"))
    .filter((x, i, all) => all.indexOf(x) === i);
  return {
    privateKey: need(env, "RELAYER_PRIVATE_KEY") as Hex,
    rpcUrl: env.ROBINHOOD_TESTNET_RPC_URL ?? "https://rpc.testnet.chain.robinhood.com",
    chainId,
    pool,
    pools: [pool, ...extra.filter((p) => p !== pool)],
    port: Number(env.RELAYER_PORT ?? 8787),
    minFees,
    defaultMinFee: BigInt(env.RELAYER_DEFAULT_MIN_FEE ?? "0"),
    minDeadlineSeconds: Number(env.RELAYER_MIN_DEADLINE_SECONDS ?? 120),
    maxQueued: Number(env.RELAYER_MAX_QUEUED ?? 8),
    minEthBalanceWei: BigInt(env.RELAYER_MIN_ETH_WEI ?? 2n * 10n ** 14n), // 0.0002 ETH ≈ 2 transacts
    allowedOrigin: env.RELAYER_ALLOWED_ORIGIN ?? "*",
    solver: loadSolverConfig(env, addr),
  };
}

function loadSolverConfig(env: NodeJS.ProcessEnv, addr: (v: string, what: string) => Hex): SolverConfig | undefined {
  const seed = env.RELAYER_SOLVER_SEED;
  const pools = (env.RELAYER_BATCH_POOLS ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => addr(x, "RELAYER_BATCH_POOLS"));
  if (!seed && pools.length === 0) return undefined;
  if (!seed || !/^0x[0-9a-fA-F]{64}$/.test(seed)) throw new Error("RELAYER_SOLVER_SEED: expected 32 bytes of hex");
  if (pools.length === 0) throw new Error("RELAYER_BATCH_POOLS: expected at least one BatchPool");
  return {
    kemSeed: Uint8Array.from(Buffer.from(seed.slice(2), "hex")),
    pools,
    quoter: addr(need(env, "RELAYER_V4_QUOTER"), "RELAYER_V4_QUOTER"),
    dataDir: env.RELAYER_DATA_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "../.data"),
    settleDelaySeconds: Number(env.RELAYER_SETTLE_DELAY_SECONDS ?? 20),
    tickSeconds: Number(env.RELAYER_SOLVER_TICK_SECONDS ?? 15),
    batchCircuit: env.RELAYER_BATCH_CIRCUIT ?? join(dirname(fileURLToPath(import.meta.url)), "../circuits/batch.json"),
  };
}
