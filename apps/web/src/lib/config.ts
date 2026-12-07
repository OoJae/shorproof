import { CURRENT_TESTNET_POOL, robinhoodTestnet } from "@shorproof/chain";
import type { KeyScope } from "@shorproof/sdk";
import { createPublicClient, http } from "viem";

/**
 * Build-time configuration (Vite inlines VITE_* variables). Testnet only: the app refuses to
 * start against any other chain until there is a reviewed mainnet deployment.
 */
export const DEPLOYMENT = CURRENT_TESTNET_POOL;
export const CHAIN = robinhoodTestnet;
export const NETWORK = "testnet" as const;
/** The pool the wallet's keys and addresses belong to: switching DEPLOYMENT switches keys with it. */
export const KEY_SCOPE: KeyScope = { network: NETWORK, pool: DEPLOYMENT.pool };

if (DEPLOYMENT.chainId !== CHAIN.id) throw new Error("deployment and chain disagree");

export const RPC_URL: string = import.meta.env.VITE_RPC_URL || CHAIN.rpcUrls.default.http[0]!;
/** Relayer base URL. Without one, private sends and withdrawals are submitted by your own wallet. */
export const RELAYER_URL: string | undefined = import.meta.env.VITE_RELAYER_URL || undefined;
export const EXPLORER = CHAIN.blockExplorers.default.url;

export const publicClient = createPublicClient({ chain: CHAIN, transport: http(RPC_URL, { retryCount: 3 }) });

export const assetByAddress = (addr: string) =>
  DEPLOYMENT.assets.find((a) => a.address.toLowerCase() === addr.toLowerCase());
