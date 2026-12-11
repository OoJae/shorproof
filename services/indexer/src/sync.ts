import { getAbiItem, type GetLogsReturnType, type PublicClient } from "viem";
import { batchPoolAbi, poolAbi, type Hex, type SwapLeafInfo } from "@shorproof/sdk";
import type { IndexerConfig } from "./config";
import { PoolState, type Leaf, type PoolEvent } from "./state";

const SHIELDED = getAbiItem({ abi: poolAbi, name: "Shielded" });
const TRANSACTED = getAbiItem({ abi: poolAbi, name: "Transacted" });
const SWAPPED = getAbiItem({ abi: poolAbi, name: "Swapped" });
const ORDER_PLACED = getAbiItem({ abi: batchPoolAbi, name: "OrderPlaced" });
const BATCH_SETTLED = getAbiItem({ abi: batchPoolAbi, name: "BatchSettled" });

/** The events that insert leaves or spend nullifiers. Pool v0–v2: */
export const POOL_EVENTS = [SHIELDED, TRANSACTED, SWAPPED] as const;
/** Pool v3 (BatchPool): */
export const BATCH_EVENTS = [SHIELDED, TRANSACTED, SWAPPED, ORDER_PLACED, BATCH_SETTLED] as const;

export type PoolLog = GetLogsReturnType<undefined, typeof BATCH_EVENTS, true, bigint, bigint>[number];

/**
 * Decoded logs to events, with the leaves each one inserts, in the SDK's terms (the same
 * mapping as `syncFromChain` in packages/sdk/src/chainSync.ts):
 * - Shielded: one leaf with its ciphertext.
 * - Transacted: two leaves with ciphertexts, two nullifiers.
 * - Swapped: change then output, both carrying the swap record; two nullifiers.
 * - OrderPlaced: the change leaf, carrying the order record; two nullifiers.
 * - BatchSettled: one leaf per non-zero output, in slot order, each with its slot and the ratios.
 */
export function toEvents(logs: readonly PoolLog[]): PoolEvent[] {
  const out: PoolEvent[] = [];
  for (const l of logs) {
    const at = { block: l.blockNumber, logIndex: l.logIndex };
    switch (l.eventName) {
      case "Shielded":
        out.push({ ...at, firstLeaf: Number(l.args.leafIndex), leaves: [{ cm: l.args.commitment, ct: l.args.encryptedNote }], nullifiers: [] });
        break;
      case "Transacted":
        out.push({
          ...at,
          firstLeaf: Number(l.args.firstLeafIndex),
          leaves: l.args.commitments.map((cm, i) => ({ cm, ct: l.args.encryptedOutputs[i]! })),
          nullifiers: [...l.args.nullifiers],
        });
        break;
      case "Swapped": {
        const r = l.args.swap;
        const swap: SwapLeafInfo = {
          nullifiers: [r.nullifiers[0], r.nullifiers[1]],
          changeHint: r.changeHint,
          assetIn: BigInt(l.args.tokenIn),
          assetOut: BigInt(l.args.tokenOut),
          amountIn: r.amountIn,
          amountOut: r.amountOut,
          fee: r.fee,
          ticket: r.ticket,
        };
        out.push({
          ...at,
          firstLeaf: Number(l.args.firstLeafIndex),
          leaves: [
            { cm: r.changeCommitment, ct: "0x", swap },
            { cm: r.outCommitment, ct: "0x", swap },
          ],
          nullifiers: [r.nullifiers[0], r.nullifiers[1]],
        });
        break;
      }
      case "OrderPlaced": {
        const r = l.args.order;
        const leaf: Leaf = {
          cm: r.changeCommitment,
          ct: "0x",
          order: {
            batchKey: BigInt(l.args.batchKey),
            tokenA: BigInt(l.args.tokenA),
            tokenB: BigInt(l.args.tokenB),
            nullifiers: [r.nullifiers[0], r.nullifiers[1]],
            changeHint: r.changeHint,
            orderCommitment: r.orderCommitment,
            orderHint: r.orderHint,
            routeId: BigInt(r.routeId),
            window: r.window,
            slot: Number(r.slot),
            ticket: r.ticket,
          },
        };
        out.push({ ...at, firstLeaf: Number(l.args.leafIndex), leaves: [leaf], nullifiers: [r.nullifiers[0], r.nullifiers[1]] });
        break;
      }
      case "BatchSettled": {
        const r = l.args.settlement;
        const batchKey = BigInt(l.args.batchKey);
        const num = [r.num[0], r.num[1]] as const;
        const den = [r.den[0], r.den[1]] as const;
        const leaves: Leaf[] = r.outputs.flatMap((cm, slot) => (cm === 0n ? [] : [{ cm, ct: "0x" as const, settle: { batchKey, slot, num, den } }]));
        out.push({ ...at, firstLeaf: Number(l.args.firstLeafIndex), leaves, nullifiers: [] });
        break;
      }
    }
  }
  return out;
}

/** Fetch and decode the pool's leaf and nullifier events in [from, to]: one eth_getLogs per chunk. */
export async function fetchEvents(
  pub: PublicClient,
  pool: Hex,
  from: bigint,
  to: bigint,
  chunk: bigint,
  batch: boolean,
): Promise<PoolEvent[]> {
  const out: PoolEvent[] = [];
  for (let a = from; a <= to; a += chunk) {
    const b = a + chunk - 1n > to ? to : a + chunk - 1n;
    const logs: readonly PoolLog[] = batch
      ? await pub.getLogs({ address: pool, events: BATCH_EVENTS, fromBlock: a, toBlock: b, strict: true })
      : await pub.getLogs({ address: pool, events: POOL_EVENTS, fromBlock: a, toBlock: b, strict: true });
    out.push(...toEvents(logs));
  }
  return out;
}

/**
 * Keeps a PoolState in step with the chain. Every tick: read logs up to head minus
 * confirmations, apply them, and publish only if the local root equals `Pool.currentRoot()`
 * at that block. On any mismatch it rolls back to the last published state and retries.
 */
export class Syncer {
  state: PoolState;
  /** False while running on a restored snapshot that hasn't matched the chain yet. */
  private trusted: boolean;
  lastSuccess = 0;

  constructor(
    private readonly pub: PublicClient,
    private readonly cfg: IndexerConfig,
    restored?: PoolState,
  ) {
    this.state = restored ?? this.fresh();
    this.trusted = !restored;
  }

  private fresh(): PoolState {
    return new PoolState(this.cfg.deployBlock - 1n);
  }

  /** Returns true if the published leaf or nullifier counts changed. */
  async tick(): Promise<boolean> {
    const head = await this.pub.getBlockNumber();
    const target = head - this.cfg.confirmations;
    if (target <= this.state.syncedBlock) {
      if (this.trusted) this.lastSuccess = Date.now();
      return false;
    }
    const before = this.state.published;
    try {
      const events = await fetchEvents(this.pub, this.cfg.pool, this.state.syncedBlock + 1n, target, this.cfg.logChunk, this.cfg.batch);
      this.state.apply(events, target);
      const onchain = await this.pub.readContract({
        address: this.cfg.pool,
        abi: poolAbi,
        functionName: "currentRoot",
        blockNumber: target,
      });
      if (onchain !== this.state.root) throw new Error(`root mismatch at block ${target}`);
    } catch (e) {
      if (this.trusted) this.state.rollback();
      else {
        this.state = this.fresh(); // a snapshot that disagrees with the chain is discarded
        this.trusted = true;
      }
      throw e;
    }
    this.state.publish();
    this.trusted = true;
    this.lastSuccess = Date.now();
    const now = this.state.published;
    return now.leafCount !== before.leafCount || now.nullifierCount !== before.nullifierCount;
  }
}
