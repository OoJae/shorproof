import { describe, expect, it } from "vitest";
import { PoolState } from "../src/state";
import { fetchEvents, Syncer } from "../src/sync";
import { FakeChain, POOL_V2, POOL_V3, testConfig, v2History, v3History } from "./fixtures";

describe("fetchEvents", () => {
  it("decodes Pool v2 logs into leaves: ciphertexts, and swap records on both swap leaves", async () => {
    const h = v2History();
    const evs = await fetchEvents(h.chain.client(), POOL_V2, 5n, 20n, 4n, false);
    const st = new PoolState(4n);
    st.apply(evs, 20n);
    expect(st.leaves).toHaveLength(h.leafCount);
    expect(st.root).toBe(h.chain.rootAt(20n));
    expect(st.leaves.map((l) => (l.swap ? "swap" : l.ct.length > 2 ? "ct" : "?"))).toEqual(["ct", "ct", "ct", "ct", "swap", "swap", "ct", "swap", "swap"]);
    expect(st.leaves[4]!.swap).toEqual(st.leaves[5]!.swap);
    expect(st.leaves[4]!.swap).toMatchObject({ amountIn: 4n, amountOut: 3n, fee: 1n, ticket: 111n });
    expect(st.nullifiers).toEqual([h.otherNf, 999n, h.myNf, 4242n, expect.any(BigInt), 4343n]);
  });

  it("decodes Pool v3 logs: an order's change leaf, settlement outputs in slot order, zeros skipped", async () => {
    const h = v3History();
    const evs = await fetchEvents(h.chain.client(), POOL_V3, 5n, 30n, 100n, true);
    const st = new PoolState(4n);
    st.apply(evs, 30n);
    expect(st.leaves).toHaveLength(h.leafCount);
    expect(st.root).toBe(h.chain.rootAt(30n));
    const orders = st.leaves.filter((l) => l.order).map((l) => l.order!);
    expect(orders.map((o) => o.slot)).toEqual([0, 1, 2, 3]);
    expect(orders.every((o) => o.batchKey === h.batchKey)).toBe(true);
    const settles = st.leaves.filter((l) => l.settle).map((l) => l.settle!);
    // Priced: alice, bob, carol (dave's slot skipped). Then the cancel refunds dave's slot 3, unpriced.
    expect(settles.map((s) => [s.slot, s.den[0] !== 0n || s.den[1] !== 0n])).toEqual([
      [0, true],
      [1, true],
      [2, true],
      [3, false],
    ]);
    // An unpriced settlement with no outputs is still an event, with no leaves.
    expect(evs.filter((e) => e.leaves.length === 0)).toHaveLength(1);
    expect(st.nullifiers).toHaveLength(8);
  });

  it("asks for v3 events only when told to: a v3 pool read as v2 doesn't add up", async () => {
    const h = v3History();
    const evs = await fetchEvents(h.chain.client(), POOL_V3, 5n, 30n, 100n, false);
    const st = new PoolState(4n);
    st.apply(evs, 30n);
    expect(st.leaves).toHaveLength(4); // the shields only
    expect(st.root).not.toBe(h.chain.rootAt(30n));
  });
});

describe("Syncer", () => {
  it("publishes only after the rebuilt root matches currentRoot at the synced block", async () => {
    const h = v2History();
    const s = new Syncer(h.chain.client(), testConfig(POOL_V2));
    expect(await s.tick()).toBe(true);
    const p = s.state.published;
    expect(p).toEqual({ leafCount: h.leafCount, nullifierCount: 6, root: h.chain.rootAt(18n), syncedBlock: 18n });
    expect(s.lastSuccess).toBeGreaterThan(0);
    // One getLogs per chunk of 4 blocks, from the deploy block.
    expect(h.chain.ranges[0]).toEqual([5n, 8n]);
    expect(h.chain.ranges.at(-1)).toEqual([17n, 18n]);
  });

  it("rolls back on a short log range and publishes once the RPC serves it all", async () => {
    const h = v2History();
    const s = new Syncer(h.chain.client(), testConfig(POOL_V2));
    h.chain.hide.add(14n); // the other's swap: no gap after it, so only the root check catches it
    await expect(s.tick()).rejects.toThrow(/root mismatch/);
    expect(s.state.published.leafCount).toBe(0);
    expect(s.state.leaves).toHaveLength(0);
    h.chain.hide.clear();
    await s.tick();
    expect(s.state.published.leafCount).toBe(h.leafCount);
  });

  it("never publishes a v3 pool indexed without its batch events", async () => {
    const h = v3History();
    const s = new Syncer(h.chain.client(), testConfig(POOL_V3, { poolVersion: "v3", batch: false }));
    await expect(s.tick()).rejects.toThrow();
    expect(s.state.published.leafCount).toBe(0);
    const ok = new Syncer(h.chain.client(), testConfig(POOL_V3, { poolVersion: "v3", batch: true }));
    await ok.tick();
    expect(ok.state.published.leafCount).toBe(h.leafCount);
    expect(ok.state.published.root).toBe(h.chain.rootAt(28n));
  });

  it("resumes from a snapshot that matches the chain, reading only new blocks", async () => {
    const h = v3History();
    const cfg = testConfig(POOL_V3, { poolVersion: "v3", batch: true, logChunk: 100n });
    h.chain.head = 23n; // up to block 21: the shields and the orders
    const first = new Syncer(h.chain.client(), cfg);
    await first.tick();
    expect(first.state.published.leafCount).toBe(8);
    const snap = JSON.parse(JSON.stringify(first.state.toSnapshot(46630, POOL_V3)));

    h.chain.head = 30n;
    h.chain.ranges.length = 0;
    const restored = new Syncer(h.chain.client(), cfg, PoolState.fromSnapshot(snap, 46630, POOL_V3));
    expect(restored.state.published.leafCount).toBe(0); // not served until it matches the chain
    await restored.tick();
    expect(h.chain.ranges).toEqual([[22n, 28n]]);
    expect(restored.state.published.leafCount).toBe(h.leafCount);
    expect(restored.state.leaves.filter((l) => l.order)).toHaveLength(4);
  });

  it("discards a snapshot that disagrees with the chain and rebuilds from the deploy block", async () => {
    const h = v2History();
    const cfg = testConfig(POOL_V2);
    const wrong = new PoolState(11n);
    wrong.apply([{ block: 12n, logIndex: 0, firstLeaf: 0, leaves: [{ cm: 1n, ct: "0x" }], nullifiers: [] }], 12n);
    wrong.publish();
    const s = new Syncer(h.chain.client(), cfg, PoolState.fromSnapshot(wrong.toSnapshot(46630, POOL_V2), 46630, POOL_V2));
    await expect(s.tick()).rejects.toThrow();
    expect(s.state.syncedBlock).toBe(4n);
    await s.tick();
    expect(s.state.published.leafCount).toBe(h.leafCount);
  });

  it("does nothing while the head is within the confirmations", async () => {
    const chain = new FakeChain(POOL_V2);
    chain.head = 6n;
    const s = new Syncer(chain.client(), testConfig(POOL_V2));
    expect(await s.tick()).toBe(false);
    expect(chain.ranges).toHaveLength(0);
  });
});
