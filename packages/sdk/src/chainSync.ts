/**
 * Sync a wallet straight from Pool events over any RPC, with no indexer.
 *
 * Reads EVERY `Shielded`, `Transacted` and `Swapped` log (and, for Pool v3, `OrderPlaced` and
 * `BatchSettled`), so the RPC sees the same range queries from every
 * wallet. Spent nullifiers come from the same logs, and there are no per-note `nullifierSpent`
 * calls that would tell the RPC which notes are yours. The rebuilt root must equal
 * `Pool.currentRoot()` at the synced block before anything is trusted.
 *
 * Incremental: keep the returned `ChainCursor` and pass it back to read only new blocks. On any
 * error, throw the scanner away and start again from the deploy block. A half-ingested range
 * can't be rolled back.
 */
import type { PublicClient } from "viem";
import { batchPoolAbi } from "./abi/batchPool";
import { poolAbi } from "./abi/pool";
import { hexToBytes, type Hex } from "./joinsplit";
import type { LeafInput, NoteScanner, SwapLeafInfo } from "./scanner";

export interface ChainCursor {
  /** Next block to read. */
  nextBlock: bigint;
  /** Block whose state the scanner and spent set now reflect. */
  syncedBlock: bigint;
  root: bigint;
}

export interface ChainSyncOptions {
  /** Blocks per getLogs request. Public Robinhood Chain RPCs accept 25,000. */
  chunk?: bigint;
  /** Wait until the RPC has at least this block (e.g. the block of a tx you just sent). */
  minBlock?: bigint;
  /** Progress callback: blocks done out of total. */
  onProgress?: (done: bigint, total: bigint) => void;
  /** Pool v3 (BatchPool): also read batch orders and settlements. */
  batch?: boolean;
}

interface LeafBatch {
  block: bigint;
  logIndex: number;
  first: number;
  leaves: LeafInput[];
  nullifiers: bigint[];
  /** A priced settlement of this batch (the scanner records it even when no leaf is ours). */
  priced?: bigint;
}

export class RpcBehindError extends Error {}

export async function syncFromChain(
  client: PublicClient,
  pool: Hex,
  from: ChainCursor | { deployBlock: bigint },
  scanner: NoteScanner,
  spent: Set<bigint>,
  opts: ChainSyncOptions = {},
): Promise<ChainCursor> {
  const chunk = opts.chunk ?? 25_000n;
  const latest = await client.getBlockNumber();
  if (opts.minBlock !== undefined && latest < opts.minBlock) {
    throw new RpcBehindError(`RPC is at block ${latest}, waiting for ${opts.minBlock}`);
  }
  const start = "nextBlock" in from ? from.nextBlock : from.deployBlock;
  const batches: LeafBatch[] = [];
  for (let lo = start; lo <= latest; lo += chunk) {
    const hi = lo + chunk - 1n > latest ? latest : lo + chunk - 1n;
    const [shielded, transacted, swapped] = await Promise.all([
      client.getContractEvents({ address: pool, abi: poolAbi, eventName: "Shielded", fromBlock: lo, toBlock: hi, strict: true }),
      client.getContractEvents({ address: pool, abi: poolAbi, eventName: "Transacted", fromBlock: lo, toBlock: hi, strict: true }),
      client.getContractEvents({ address: pool, abi: poolAbi, eventName: "Swapped", fromBlock: lo, toBlock: hi, strict: true }),
    ]);
    for (const l of shielded) {
      batches.push({
        block: l.blockNumber,
        logIndex: l.logIndex,
        first: Number(l.args.leafIndex),
        leaves: [{ cm: l.args.commitment, ct: hexToBytes(l.args.encryptedNote) }],
        nullifiers: [],
      });
    }
    for (const l of transacted) {
      batches.push({
        block: l.blockNumber,
        logIndex: l.logIndex,
        first: Number(l.args.firstLeafIndex),
        leaves: l.args.commitments.map((cm, i) => ({ cm, ct: hexToBytes(l.args.encryptedOutputs[i]!) })),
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
      batches.push({
        block: l.blockNumber,
        logIndex: l.logIndex,
        first: Number(l.args.firstLeafIndex),
        leaves: [
          { cm: r.changeCommitment, swap },
          { cm: r.outCommitment, swap },
        ],
        nullifiers: [r.nullifiers[0], r.nullifiers[1]],
      });
    }
    if (opts.batch) {
      const [placed, settled] = await Promise.all([
        client.getContractEvents({ address: pool, abi: batchPoolAbi, eventName: "OrderPlaced", fromBlock: lo, toBlock: hi, strict: true }),
        client.getContractEvents({ address: pool, abi: batchPoolAbi, eventName: "BatchSettled", fromBlock: lo, toBlock: hi, strict: true }),
      ]);
      for (const l of placed) {
        const r = l.args.order;
        batches.push({
          block: l.blockNumber,
          logIndex: l.logIndex,
          first: Number(l.args.leafIndex),
          leaves: [
            {
              cm: r.changeCommitment,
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
            },
          ],
          nullifiers: [r.nullifiers[0], r.nullifiers[1]],
        });
      }
      for (const l of settled) {
        const r = l.args.settlement;
        const batchKey = BigInt(l.args.batchKey);
        const num = [r.num[0], r.num[1]] as const;
        const den = [r.den[0], r.den[1]] as const;
        const leaves: LeafInput[] = [];
        r.outputs.forEach((cm, slot) => {
          if (cm !== 0n) leaves.push({ cm, settle: { batchKey, slot, num, den } });
        });
        batches.push({
          block: l.blockNumber,
          logIndex: l.logIndex,
          first: Number(l.args.firstLeafIndex),
          leaves,
          nullifiers: [],
          priced: den[0] !== 0n || den[1] !== 0n ? batchKey : undefined,
        });
      }
    }
    opts.onProgress?.(hi - start + 1n, latest - start + 1n);
  }
  batches.sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1));

  for (const b of batches) {
    scanner.ingest(b.first, b.leaves); // throws on any gap: positions must be contiguous
    for (const nf of b.nullifiers) spent.add(nf);
    if (b.priced !== undefined) scanner.markPriced(b.priced);
  }

  const root = await client.readContract({ address: pool, abi: poolAbi, functionName: "currentRoot", blockNumber: latest });
  if (scanner.tree.root() !== root) {
    throw new Error(`rebuilt root does not match Pool.currentRoot() at block ${latest}; resync from the deploy block`);
  }
  return { nextBlock: latest + 1n, syncedBlock: latest, root };
}
