import type { Hex } from "@shorproof/sdk";

export interface RelayerConfig {
  privateKey: Hex;
  rpcUrl: string;
  chainId: number;
  pool: Hex;
  port: number;
  /** token (lowercase) -> min fee in raw units */
  minFees: Record<string, bigint>;
  defaultMinFee: bigint;
  minDeadlineSeconds: number;
  maxQueued: number;
  minEthBalanceWei: bigint;
  allowedOrigin: string;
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
  return {
    privateKey: need(env, "RELAYER_PRIVATE_KEY") as Hex,
    rpcUrl: env.ROBINHOOD_TESTNET_RPC_URL ?? "https://rpc.testnet.chain.robinhood.com",
    chainId,
    pool: need(env, "SHORPROOF_POOL_TESTNET").toLowerCase() as Hex,
    port: Number(env.RELAYER_PORT ?? 8787),
    minFees,
    defaultMinFee: BigInt(env.RELAYER_DEFAULT_MIN_FEE ?? "0"),
    minDeadlineSeconds: Number(env.RELAYER_MIN_DEADLINE_SECONDS ?? 120),
    maxQueued: Number(env.RELAYER_MAX_QUEUED ?? 8),
    minEthBalanceWei: BigInt(env.RELAYER_MIN_ETH_WEI ?? 2n * 10n ** 14n), // 0.0002 ETH ≈ 2 transacts
    allowedOrigin: env.RELAYER_ALLOWED_ORIGIN ?? "*",
  };
}
