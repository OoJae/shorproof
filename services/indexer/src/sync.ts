import type { PublicClient } from "viem";
import { poolAbi, type Hex, type SwapLeafInfo } from "@shorproof/sdk";
import type { IndexerConfig } from "./config";
import { PoolState, type PoolEvent } from "./state";

/** Fetch and decode Shielded, Transacted and Swapped logs in [from, to], chunked. */
export async function fetchEvents(
  pub: PublicClient,
  pool: Hex,
  from: bigint,
  to: bigint,
  chunk: bigint,
): Promise<PoolEvent[]> {
  const out: PoolEvent[] = [];
  for (let a = from; a <= to; a += chunk) {
    const b = a + chunk - 1n > to ? to : a + chunk - 1n;
    const [shielded, transacted, swapped] = await Promise.all([
      pub.getContractEvents({ address: pool, abi: poolAbi, eventName: "Shielded", fromBlock: a, toBlock: b, strict: true }),
      pub.getContractEvents({ address: pool, abi: poolAbi, eventName: "Transacted", fromBlock: a, toBlock: b, strict: true }),
      pub.getContractEvents({ address: pool, abi: poolAbi, eventName: "Swapped", fromBlock: a, toBlock: b, strict: true }),
    ]);
    for (const l of shielded) {
      out.push({
        block: l.blockNumber,
        logIndex: l.logIndex,
        firstLeaf: Number(l.args.leafIndex),
        leaves: [{ cm: l.args.commitment, ct: l.args.encryptedNote }],
        nullifiers: [],
      });
    }
    for (const l of transacted) {
      out.push({
        block: l.blockNumber,
        logIndex: l.logIndex,
        firstLeaf: Number(l.args.firstLeafIndex),
        leaves: l.args.commitments.map((cm, i) => ({ cm, ct: l.args.encryptedOutputs[i]! })),
        nullifiers: [...l.args.nullifiers],
      });
    }
    for (const l of swapped) {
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
        block: l.blockNumber,
        logIndex: l.logIndex,
        firstLeaf: Number(l.args.firstLeafIndex),
        leaves: [
          { cm: r.changeCommitment, ct: "0x", swap },
          { cm: r.outCommitment, ct: "0x", swap },
        ],
        nullifiers: [r.nullifiers[0], r.nullifiers[1]],
      });
    }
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
    this.state = restored ?? new PoolState(cfg.deployBlock - 1n);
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
      this.lastSuccess = Date.now();
      return false;
    }
    const before = this.state.published;
    try {
      const events = await fetchEvents(this.pub, this.cfg.pool, this.state.syncedBlock + 1n, target, this.cfg.logChunk);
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
