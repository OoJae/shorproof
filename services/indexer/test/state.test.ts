import { describe, expect, it } from "vitest";
import { MerkleTree, type OrderLeafInfo, type SwapLeafInfo } from "@shorproof/sdk";
import { type Leaf, PoolState, pageParams, type PoolEvent } from "../src/state";

const POOL = "0x88142abade2578a45ff5dbc20fdd46f530a0af8c";
const shield = (block: bigint, logIndex: number, first: number, cm: bigint): PoolEvent => ({
  block,
  logIndex,
  firstLeaf: first,
  leaves: [{ cm, ct: "0xaa" }],
  nullifiers: [],
});
const transact = (block: bigint, logIndex: number, first: number, cms: [bigint, bigint], nfs: [bigint, bigint]): PoolEvent => ({
  block,
  logIndex,
  firstLeaf: first,
  leaves: cms.map((cm) => ({ cm, ct: "0xbb" as const })),
  nullifiers: nfs,
});

const SWAP: SwapLeafInfo = { nullifiers: [21n, 22n], changeHint: 23n, assetIn: 1n, assetOut: 2n, amountIn: 40n, amountOut: 39n, fee: 1n, ticket: 24n };
const swapped = (block: bigint, logIndex: number, first: number, cms: [bigint, bigint]): PoolEvent => ({
  block,
  logIndex,
  firstLeaf: first,
  leaves: cms.map((cm) => ({ cm, ct: "0x" as const, swap: SWAP })),
  nullifiers: [...SWAP.nullifiers],
});

const ORDER: OrderLeafInfo = {
  batchKey: 31n,
  tokenA: 1n,
  tokenB: 2n,
  nullifiers: [32n, 33n],
  changeHint: 34n,
  orderCommitment: 35n,
  orderHint: 36n,
  routeId: 37n,
  window: 38n,
  slot: 3,
  ticket: 39n,
};
const placed = (block: bigint, logIndex: number, first: number, cm: bigint): PoolEvent => ({
  block,
  logIndex,
  firstLeaf: first,
  leaves: [{ cm, ct: "0x", order: ORDER }],
  nullifiers: [...ORDER.nullifiers],
});
const settled = (block: bigint, logIndex: number, first: number, cms: bigint[]): PoolEvent => ({
  block,
  logIndex,
  firstLeaf: first,
  leaves: cms.map((cm, i): Leaf => ({ cm, ct: "0x", settle: { batchKey: 31n, slot: i * 2, num: [5n, 6n], den: [7n, 8n] } })),
  nullifiers: [],
});

const rootOf = (cms: bigint[]) => {
  const t = new MerkleTree();
  for (const c of cms) t.insert(c);
  return t.root();
};

describe("PoolState", () => {
  it("applies out-of-order logs in (block, logIndex) order", () => {
    const s = new PoolState(99n);
    s.apply([transact(101n, 0, 1, [12n, 13n], [7n, 8n]), shield(100n, 3, 0, 11n)], 105n);
    expect(s.leaves.map((l) => l.cm)).toEqual([11n, 12n, 13n]);
    expect(s.nullifiers).toEqual([7n, 8n]);
    expect(s.root).toBe(rootOf([11n, 12n, 13n]));
    expect(s.syncedBlock).toBe(105n);
  });

  it("rejects a gap without changing anything", () => {
    const s = new PoolState(99n);
    s.apply([shield(100n, 0, 0, 1n)], 100n);
    expect(() => s.apply([shield(101n, 0, 0, 2n), shield(102n, 0, 2, 3n)], 102n)).toThrow(/leaf gap/);
    expect(s.leaves).toHaveLength(1);
    expect(s.syncedBlock).toBe(100n);
  });

  it("rejects events outside the requested range", () => {
    const s = new PoolState(99n);
    expect(() => s.apply([shield(99n, 0, 0, 1n)], 100n)).toThrow(/outside range/);
    expect(() => s.apply([shield(101n, 0, 0, 1n)], 100n)).toThrow(/outside range/);
  });

  it("serves only published data and rolls back to it", () => {
    const s = new PoolState(99n);
    s.apply([shield(100n, 0, 0, 1n)], 100n);
    s.publish();
    s.apply([transact(101n, 0, 1, [2n, 3n], [9n, 10n])], 101n);
    expect(s.published.leafCount).toBe(1);
    s.rollback();
    expect(s.leaves).toHaveLength(1);
    expect(s.nullifiers).toHaveLength(0);
    expect(s.syncedBlock).toBe(100n);
    expect(s.root).toBe(rootOf([1n]));
    // and can continue from there
    s.apply([transact(101n, 0, 1, [2n, 3n], [9n, 10n])], 101n);
    expect(s.root).toBe(rootOf([1n, 2n, 3n]));
  });

  it("applies swaps: two leaves with swap data, two nullifiers", () => {
    const s = new PoolState(99n);
    s.apply([swapped(101n, 0, 1, [12n, 13n]), shield(100n, 0, 0, 11n)], 101n);
    expect(s.leaves.map((l) => l.cm)).toEqual([11n, 12n, 13n]);
    expect(s.leaves[1]!.swap).toEqual(SWAP);
    expect(s.leaves[0]!.swap).toBeUndefined();
    expect(s.nullifiers).toEqual([21n, 22n]);
    expect(s.root).toBe(rootOf([11n, 12n, 13n]));
  });

  it("round-trips swap, order and settlement data through a snapshot, and still loads v1 and v2 snapshots", () => {
    const s = new PoolState(99n);
    s.apply([shield(100n, 0, 0, 11n), swapped(100n, 1, 1, [12n, 13n]), placed(100n, 2, 3, 14n), settled(100n, 3, 4, [15n, 16n])], 100n);
    s.publish();
    const snap = JSON.parse(JSON.stringify(s.toSnapshot(46630, POOL)));
    expect(snap.version).toBe(3);
    const r = PoolState.fromSnapshot(snap, 46630, POOL);
    expect(r.leaves).toEqual(s.leaves);
    expect(r.leaves.map((l) => (l.swap ? "swap" : l.order ? "order" : l.settle ? "settle" : "ct"))).toEqual(["ct", "swap", "swap", "order", "settle", "settle"]);
    const v1 = { ...snap, version: 1, leaves: [{ cm: "0xb", ct: "0xaa" }], nullifiers: [] };
    expect(PoolState.fromSnapshot(v1, 46630, POOL).leaves).toEqual([{ cm: 11n, ct: "0xaa" }]);
    const v2 = { ...snap, version: 2, leaves: [{ cm: "0xc", ct: "0x", swap: snap.leaves[1].swap }], nullifiers: [] };
    expect(PoolState.fromSnapshot(v2, 46630, POOL).leaves).toEqual([{ cm: 12n, ct: "0x", swap: SWAP }]);
    expect(() => PoolState.fromSnapshot({ ...snap, version: 4 }, 46630, POOL)).toThrow(/different pool/);
  });

  it("round-trips a snapshot of the published state only", () => {
    const s = new PoolState(99n);
    s.apply([shield(100n, 0, 0, 1n), transact(100n, 1, 1, [2n, 3n], [4n, 5n])], 100n);
    s.publish();
    s.apply([shield(101n, 0, 3, 6n)], 101n); // unpublished: not in the snapshot
    const r = PoolState.fromSnapshot(s.toSnapshot(46630, POOL), 46630, POOL);
    expect(r.leaves.map((l) => l.cm)).toEqual([1n, 2n, 3n]);
    expect(r.nullifiers).toEqual([4n, 5n]);
    expect(r.syncedBlock).toBe(100n);
    expect(r.root).toBe(rootOf([1n, 2n, 3n]));
    expect(r.published.leafCount).toBe(0); // must be re-verified on-chain before serving
    expect(() => PoolState.fromSnapshot(s.toSnapshot(46630, POOL), 4663, POOL)).toThrow(/different pool/);
  });
});

describe("pageParams", () => {
  const u = (q: string) => new URL(`http://x/leaves?${q}`);
  it("defaults and clamps", () => {
    expect(pageParams(u(""), 500)).toEqual({ from: 0, limit: 500 });
    expect(pageParams(u("from=10&limit=9999"), 500)).toEqual({ from: 10, limit: 500 });
  });
  it("rejects junk", () => {
    for (const q of ["from=-1", "from=1.5", "limit=0", "from=abc", "limit=1e400"]) expect(pageParams(u(q), 500)).toBeNull();
  });
});
