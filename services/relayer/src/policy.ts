import {
  type BatchRelayTransaction,
  type Hex,
  type OrderOpening,
  type OrderRelayTransaction,
  RelayError,
  type RelayTransaction,
  type SwapRelayTransaction,
} from "@shorproof/sdk";
import type { RelayerConfig } from "./config";

const EPOCH_SECONDS = 86_400;

/** The pool a request targets: its `pool` if this relayer serves it, else the default. */
export function selectPool(requested: Hex | undefined, cfg: Pick<RelayerConfig, "pool" | "pools">): Hex {
  if (requested === undefined) return cfg.pool;
  if (!cfg.pools.includes(requested)) throw new RelayError(422, `this relayer doesn't serve pool ${requested}`);
  return requested;
}

function checkCommon(
  t: { relayer: Hex; fee: bigint; deadline: bigint },
  token: Hex,
  cfg: RelayerConfig,
  relayerAddress: string,
  nowSeconds: number,
): void {
  if (t.relayer !== relayerAddress.toLowerCase()) {
    throw new RelayError(422, `relayer must be ${relayerAddress} (the fee is bound to it in the proof)`);
  }
  const min = cfg.minFees[token] ?? cfg.defaultMinFee;
  if (t.fee < min) throw new RelayError(422, `fee below minimum ${min} for ${token}`);
  if (t.deadline < BigInt(nowSeconds + cfg.minDeadlineSeconds)) {
    throw new RelayError(422, `deadline must be at least ${cfg.minDeadlineSeconds}s in the future`);
  }
}

/** Business rules a relayer applies before it spends any gas. Pure: easy to test. */
export function checkPolicy(t: RelayTransaction, cfg: RelayerConfig, relayerAddress: string, nowSeconds: number): void {
  checkCommon(t, t.token, cfg, relayerAddress, nowSeconds);
  if (t.publicOut !== 0n && t.recipient === "0x0000000000000000000000000000000000000000") {
    throw new RelayError(422, "unshield needs a recipient");
  }
}

/**
 * Swap rules. The fee is in tokenIn. The proof's epoch must be today's (UTC): a proof made just
 * before midnight is refused here rather than failing on-chain, and the wallet re-proves.
 */
export function checkSwapPolicy(t: SwapRelayTransaction, cfg: RelayerConfig, relayerAddress: string, nowSeconds: number): void {
  checkCommon(t, t.tokenIn, cfg, relayerAddress, nowSeconds);
  if (t.tokenIn === t.tokenOut) throw new RelayError(422, "tokenIn and tokenOut must differ");
  if (t.amountIn === 0n) throw new RelayError(422, "amountIn must be positive");
  const epoch = Math.floor(nowSeconds / EPOCH_SECONDS);
  if (t.epoch !== epoch) throw new RelayError(422, `epoch must be today's (${epoch}); re-prove`);
  // Leave room for the tx to land before the day ends.
  if (nowSeconds + 60 >= (epoch + 1) * EPOCH_SECONDS) throw new RelayError(422, "too close to the epoch boundary; retry in a minute");
}

function checkEpoch(epoch: number, nowSeconds: number): void {
  const today = Math.floor(nowSeconds / EPOCH_SECONDS);
  if (epoch !== today) throw new RelayError(422, `epoch must be today's (${today}); re-prove`);
  if (nowSeconds + 60 >= (today + 1) * EPOCH_SECONDS) throw new RelayError(422, "too close to the epoch boundary; retry in a minute");
}

function checkDeadline(deadline: bigint, cfg: RelayerConfig, nowSeconds: number): void {
  if (deadline < BigInt(nowSeconds + cfg.minDeadlineSeconds)) {
    throw new RelayError(422, `deadline must be at least ${cfg.minDeadlineSeconds}s in the future`);
  }
}

/** The batch pool a request targets: it must be one this relayer's solver serves. */
export function selectBatchPool(requested: Hex | undefined, cfg: Pick<RelayerConfig, "pool" | "pools" | "solver">): Hex {
  if (!cfg.solver) throw new RelayError(503, "this relayer doesn't run a batch solver");
  const pool = requested ?? cfg.solver.pools[0]!;
  if (!cfg.solver.pools.includes(pool)) throw new RelayError(422, `pool ${pool} isn't a batch pool this relayer settles`);
  return pool;
}

/**
 * Order rules, checked against the opening the solver decrypted. Placing pays the relayer nothing
 * (the order's ext_hash names no relayer): the fee comes at settlement, so the opening must carry
 * at least the minimum fee in the input token.
 */
export function checkOrderPolicy(t: OrderRelayTransaction, opening: OrderOpening, cfg: RelayerConfig, nowSeconds: number): void {
  if (BigInt(t.tokenA) >= BigInt(t.tokenB)) throw new RelayError(422, "tokenA must be below tokenB");
  checkDeadline(t.deadline, cfg, nowSeconds);
  checkEpoch(t.epoch, nowSeconds);
  const tokenIn = opening.side ? t.tokenB : t.tokenA;
  const min = cfg.minFees[tokenIn] ?? cfg.defaultMinFee;
  if (opening.fee < min) throw new RelayError(422, `order fee below minimum ${min} for ${tokenIn}`);
}

/** Cancels: unpriced settlements only (refunds with no fee, no AMM trade). The relayer is paid nothing. */
export function checkCancelPolicy(t: BatchRelayTransaction, cfg: RelayerConfig, nowSeconds: number): void {
  if (BigInt(t.tokenA) >= BigInt(t.tokenB)) throw new RelayError(422, "tokenA must be below tokenB");
  const priced = t.filled[0] !== 0n || t.filled[1] !== 0n || t.fees[0] !== 0n || t.fees[1] !== 0n || t.delta !== 0n || t.ammOut !== 0n;
  if (priced) throw new RelayError(422, "only unpriced settlements (cancels) are accepted here");
  if (t.outputs.every((x) => x === 0n)) throw new RelayError(422, "a cancel must refund at least one order");
  checkDeadline(t.deadline, cfg, nowSeconds);
}
