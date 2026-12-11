/**
 * The indexer's view of one Pool: every leaf in order (commitment plus ciphertext or event data)
 * and every spent nullifier. Pure state, no I/O. Data becomes visible to clients only after
 * `publish`, which the syncer calls once the local root matches the chain.
 */
import {
  MerkleTree,
  orderFromWire,
  orderToWire,
  settleFromWire,
  settleToWire,
  swapFromWire,
  swapToWire,
  type Hex,
  type LeafWire,
  type OrderLeafInfo,
  type SettleLeafInfo,
  type SwapLeafInfo,
} from "@shorproof/sdk";

/** One leaf. At most one of swap, order and settle is set; `ct` is "0x" when one is. */
export interface Leaf {
  cm: bigint;
  ct: Hex;
  /** Both leaves of a Swapped event (Pool v2+). */
  swap?: SwapLeafInfo;
  /** The change leaf of an OrderPlaced event (Pool v3). */
  order?: OrderLeafInfo;
  /** Each output leaf of a BatchSettled event, with the slot it settles (Pool v3). */
  settle?: SettleLeafInfo;
}

/** One Shielded, Transacted, Swapped, OrderPlaced or BatchSettled log, decoded. */
export interface PoolEvent {
  block: bigint;
  logIndex: number;
  firstLeaf: number;
  /** Empty for a settlement that skipped every slot. */
  leaves: Leaf[];
  nullifiers: bigint[]; // empty for Shielded and BatchSettled
}

export interface Published {
  leafCount: number;
  nullifierCount: number;
  root: bigint;
  syncedBlock: bigint;
}

/** Version 2 adds `swap` on swap leaves, version 3 `order` and `settle`. Older versions still load. */
export interface Snapshot {
  version: 1 | 2 | 3;
  chainId: number;
  pool: string;
  syncedBlock: string;
  leaves: LeafWire[];
  nullifiers: string[];
}

export const hex32 = (x: bigint) => `0x${x.toString(16).padStart(64, "0")}` as Hex;

/** A leaf in the SDK's wire format (`LeafWire`), as `syncFromIndexer` reads it. */
export function leafToWire(l: Leaf): LeafWire {
  const w: LeafWire = { cm: hex32(l.cm), ct: l.ct };
  if (l.swap) w.swap = swapToWire(l.swap);
  if (l.order) w.order = orderToWire(l.order);
  if (l.settle) w.settle = settleToWire(l.settle);
  return w;
}

export function leafFromWire(w: LeafWire): Leaf {
  const l: Leaf = { cm: BigInt(w.cm), ct: w.ct };
  if (w.swap) l.swap = swapFromWire(w.swap);
  if (w.order) l.order = orderFromWire(w.order);
  if (w.settle) l.settle = settleFromWire(w.settle);
  return l;
}

export const sortEvents = (evs: PoolEvent[]): PoolEvent[] =>
  [...evs].sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1));

export class PoolState {
  readonly leaves: Leaf[] = [];
  readonly nullifiers: bigint[] = [];
  private tree = new MerkleTree();
  syncedBlock: bigint;
  private pub: Published;

  constructor(startBlock: bigint) {
    this.syncedBlock = startBlock;
    this.pub = { leafCount: 0, nullifierCount: 0, root: this.tree.root(), syncedBlock: startBlock };
  }

  get root(): bigint {
    return this.tree.root();
  }

  get published(): Published {
    return this.pub;
  }

  /**
   * Apply all events for blocks (syncedBlock, toBlock]. Validates the whole batch before
   * touching state: every event must start exactly where the previous one ended.
   */
  apply(events: PoolEvent[], toBlock: bigint): void {
    if (toBlock < this.syncedBlock) throw new Error(`toBlock ${toBlock} is behind syncedBlock ${this.syncedBlock}`);
    const sorted = sortEvents(events);
    let expect = this.leaves.length;
    for (const ev of sorted) {
      if (ev.block <= this.syncedBlock || ev.block > toBlock) throw new Error(`event at block ${ev.block} outside range`);
      if (ev.firstLeaf !== expect) throw new Error(`leaf gap: expected ${expect}, event starts at ${ev.firstLeaf}`);
      expect += ev.leaves.length;
    }
    for (const ev of sorted) {
      for (const l of ev.leaves) {
        this.tree.insert(l.cm);
        this.leaves.push(l);
      }
      this.nullifiers.push(...ev.nullifiers);
    }
    this.syncedBlock = toBlock;
  }

  /** Make the current state visible to clients. Call only after checking `root` on-chain. */
  publish(): void {
    this.pub = {
      leafCount: this.leaves.length,
      nullifierCount: this.nullifiers.length,
      root: this.tree.root(),
      syncedBlock: this.syncedBlock,
    };
  }

  /** Drop everything after the published state (e.g. the RPC served a short log range). */
  rollback(): void {
    const { leafCount, nullifierCount, syncedBlock } = this.pub;
    this.leaves.length = leafCount;
    this.nullifiers.length = nullifierCount;
    this.syncedBlock = syncedBlock;
    this.tree = new MerkleTree();
    for (const l of this.leaves) this.tree.insert(l.cm);
  }

  toSnapshot(chainId: number, pool: string): Snapshot {
    const { leafCount, nullifierCount, syncedBlock } = this.pub;
    return {
      version: 3,
      chainId,
      pool: pool.toLowerCase(),
      syncedBlock: syncedBlock.toString(),
      leaves: this.leaves.slice(0, leafCount).map(leafToWire),
      nullifiers: this.nullifiers.slice(0, nullifierCount).map((n) => `0x${n.toString(16)}`),
    };
  }

  /** Restore a snapshot. The caller must re-check `root` on-chain before trusting it. */
  static fromSnapshot(s: Snapshot, chainId: number, pool: string): PoolState {
    if (![1, 2, 3].includes(s.version) || s.chainId !== chainId || s.pool !== pool.toLowerCase()) {
      throw new Error("snapshot is for a different pool");
    }
    const st = new PoolState(BigInt(s.syncedBlock));
    for (const w of s.leaves) {
      const l = leafFromWire(w);
      st.tree.insert(l.cm);
      st.leaves.push(l);
    }
    st.nullifiers.push(...s.nullifiers.map((n) => BigInt(n)));
    return st;
  }
}

/** Parse `from`/`limit` query params; clamp limit to [1, max]. */
export function pageParams(url: URL, max: number): { from: number; limit: number } | null {
  const from = Number(url.searchParams.get("from") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? String(max));
  if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(limit) || limit < 1) return null;
  return { from, limit: Math.min(limit, max) };
}
