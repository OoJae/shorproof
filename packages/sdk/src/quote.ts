/**
 * Quotes for private swaps, so a wallet or agent can set `minAmountOut` (bound into the proof).
 *
 * `quoter` is any contract with Uniswap V4Quoter's `quoteExactInputSingle`: our V4MiniQuoter on
 * testnet (contracts/src/periphery), Uniswap's V4Quoter on mainnet. It's called with eth_call, so
 * the RPC learns the pair and size you're pricing, but not who you are or which notes you hold.
 */
import { decodeAbiParameters, type PublicClient } from "viem";
import type { Hex } from "./joinsplit";

const poolKeyComponents = [
  { name: "currency0", type: "address" },
  { name: "currency1", type: "address" },
  { name: "fee", type: "uint24" },
  { name: "tickSpacing", type: "int24" },
  { name: "hooks", type: "address" },
] as const;

export const quoterAbi = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "poolKey", type: "tuple", components: poolKeyComponents },
          { name: "zeroForOne", type: "bool" },
          { name: "exactAmount", type: "uint128" },
          { name: "hookData", type: "bytes" },
        ],
      },
    ],
    outputs: [
      { name: "amountOut", type: "uint256" },
      { name: "gasEstimate", type: "uint256" },
    ],
  },
] as const;

export interface PoolKey {
  currency0: Hex;
  currency1: Hex;
  fee: number;
  tickSpacing: number;
  hooks: Hex;
}

/** The v4 adapter's route bytes (abi.encode(PoolKey)) back into a key. */
export function decodeRoute(route: Hex): PoolKey {
  const [k] = decodeAbiParameters([{ type: "tuple", components: poolKeyComponents }], route);
  return {
    currency0: k.currency0.toLowerCase() as Hex,
    currency1: k.currency1.toLowerCase() as Hex,
    fee: k.fee,
    tickSpacing: k.tickSpacing,
    hooks: k.hooks.toLowerCase() as Hex,
  };
}

/** Exact-input quote for `amountIn` of `tokenIn` through `route`. Throws if the route doesn't trade tokenIn. */
export async function quoteExactIn(client: PublicClient, quoter: Hex, route: Hex, tokenIn: Hex, amountIn: bigint): Promise<bigint> {
  const key = decodeRoute(route);
  const t = tokenIn.toLowerCase();
  if (t !== key.currency0 && t !== key.currency1) throw new Error("route doesn't trade tokenIn");
  const { result } = await client.simulateContract({
    address: quoter,
    abi: quoterAbi,
    functionName: "quoteExactInputSingle",
    args: [{ poolKey: key, zeroForOne: t === key.currency0, exactAmount: amountIn, hookData: "0x" }],
  });
  return result[0];
}

/** The minimum output for a quote with `slippageBps` tolerance (50 = 0.5%), rounded down. */
export function minOutForSlippage(quoted: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) throw new Error("slippage must be 0..10000 bps");
  return (quoted * BigInt(10_000 - slippageBps)) / 10_000n;
}
