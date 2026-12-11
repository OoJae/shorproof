import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { type PublicClient } from "viem";
import { type IndexerInfo, type LeavesPage, NoteScanner, type NullifiersPage, poolAbi, syncFromChain, syncFromIndexer } from "@shorproof/sdk";
import { createIndexerServer } from "../src/app";
import type { IndexerConfig } from "../src/config";
import { Syncer } from "../src/sync";
import { type FakeChain, type Person, POOL_V2, POOL_V3, plain, testConfig, v2History, v3History } from "./fixtures";

const open: Server[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function serve(syncer: Syncer, cfg: IndexerConfig): Promise<string> {
  const server = createIndexerServer(syncer, cfg);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  open.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const scannerFor = (p: Person) => new NoteScanner({ npk: p.keys.npk, nk: p.keys.nk, kemSecretKey: p.kem.secretKey });

const isKnownRoot = (client: PublicClient, pool: `0x${string}`) => (root: bigint) =>
  client.readContract({ address: pool, abi: poolAbi, functionName: "isKnownRoot", args: [root] });

/** Everything a wallet derives from a sync, as plain JSON. */
const view = (s: NoteScanner, spent: Set<bigint>) =>
  plain({
    root: s.tree.root(),
    size: s.tree.size,
    owned: s.owned(),
    unspent: s.unspent(spent).map((o) => o.position),
    orders: s.orders(),
    priced: [...s.pricedBatches],
    tickets: [...s.usedTickets],
    spent: [...spent].sort((a, b) => (a < b ? -1 : 1)),
  });

/** A wallet's view through the indexer and through Pool events, on the same chain. */
async function bothWays(chain: FakeChain, pool: `0x${string}`, url: string, p: Person, batch: boolean) {
  const client = chain.client();
  const viaChain = scannerFor(p);
  const chainSpent = new Set<bigint>();
  await syncFromChain(client, pool, { deployBlock: 5n }, viaChain, chainSpent, { batch });
  const viaIndexer = scannerFor(p);
  const indexerSpent = new Set<bigint>();
  const r = await syncFromIndexer(url, viaIndexer, indexerSpent, 0, { expect: { chainId: 46630, pool }, isKnownRoot: isKnownRoot(client, pool) });
  return { chain: view(viaChain, chainSpent), indexer: view(viaIndexer, indexerSpent), r, viaIndexer, indexerSpent };
}

describe("indexer + syncFromIndexer, against syncFromChain on the same chain", () => {
  it("Pool v2: every wallet sees the same notes, swaps and spends either way", async () => {
    const h = v2History();
    const cfg = testConfig(POOL_V2);
    const syncer = new Syncer(h.chain.client(), cfg);
    await syncer.tick();
    const url = await serve(syncer, cfg);
    for (const p of [h.me, h.other]) {
      const w = await bothWays(h.chain, POOL_V2, url, p, false);
      expect(w.indexer).toEqual(w.chain);
      expect(w.r.info).toMatchObject({ poolVersion: "v2", batch: false, leafCount: h.leafCount, nullifierCount: 6 });
    }
    const me = await bothWays(h.chain, POOL_V2, url, h.me, false);
    // 7 shielded, 2 received, the 7 swapped into change 2 + 3 AMD out.
    expect(me.viaIndexer.owned().map((o) => [o.position, o.note.value])).toEqual([
      [1, 7n],
      [2, 2n],
      [4, 2n],
      [5, 3n],
    ]);
    expect(me.viaIndexer.unspent(me.indexerSpent).map((o) => o.position)).toEqual([2, 4, 5]);
  });

  it("Pool v3: orders, fills, refunds, cancels and priced batches match, person by person", async () => {
    const h = v3History();
    const cfg = testConfig(POOL_V3, { poolVersion: "v3", batch: true });
    const syncer = new Syncer(h.chain.client(), cfg);
    await syncer.tick();
    const url = await serve(syncer, cfg);
    const states: string[] = [];
    for (const p of h.people) {
      const w = await bothWays(h.chain, POOL_V3, url, p, true);
      expect(w.indexer).toEqual(w.chain);
      expect([...w.viaIndexer.pricedBatches]).toEqual([h.batchKey]);
      states.push(...w.viaIndexer.orders().map((o) => o.state));
    }
    expect(states).toEqual(["filled", "filled", "refunded", "cancelled"]);
  });

  it("Pool v3, incrementally: a wallet that synced before the settlement picks up the rest", async () => {
    const h = v3History();
    const cfg = testConfig(POOL_V3, { poolVersion: "v3", batch: true });
    const head = h.chain.head;
    h.chain.head = 23n; // published up to block 21: shields and orders
    const syncer = new Syncer(h.chain.client(), cfg);
    await syncer.tick();
    const url = await serve(syncer, cfg);
    const alice = h.people[0]!;
    const s = scannerFor(alice);
    const spent = new Set<bigint>();
    const first = await syncFromIndexer(url, s, spent, 0, { expect: { chainId: 46630, pool: POOL_V3 } });
    expect(s.openOrders()).toHaveLength(1);
    expect(first.nullifiersSeen).toBe(8);

    // Nothing new yet: the wallet is told so before anything is read.
    await expect(syncFromIndexer(url, s, spent, first.nullifiersSeen, { afterBlock: BigInt(first.info.syncedBlock) })).rejects.toThrow(/block 21/);

    h.chain.head = head;
    await syncer.tick();
    await syncFromIndexer(url, s, spent, first.nullifiersSeen, { afterBlock: BigInt(first.info.syncedBlock), isKnownRoot: isKnownRoot(h.chain.client(), POOL_V3) });
    const full = await bothWays(h.chain, POOL_V3, url, alice, true);
    expect(view(s, spent)).toEqual(full.chain);
    expect(s.orders()[0]!.state).toBe("filled");
  });
});

describe("HTTP API", () => {
  async function setup() {
    const h = v2History();
    const cfg = testConfig(POOL_V2);
    const syncer = new Syncer(h.chain.client(), cfg);
    await syncer.tick();
    return { h, syncer, url: await serve(syncer, cfg) };
  }

  it("/info names the pool and version; CORS allows the configured origin", async () => {
    const { url, h } = await setup();
    const res = await fetch(`${url}/info`);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://app.shorproof.dev");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const info = (await res.json()) as IndexerInfo;
    expect(info).toMatchObject({ chainId: 46630, pool: POOL_V2, poolVersion: "v2", batch: false, deployBlock: "5", syncedBlock: "18", leafCount: 9, stale: false });
    expect(BigInt(info.root)).toBe(h.chain.rootAt(18n));

    const pre = await fetch(`${url}/leaves`, { method: "OPTIONS" });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("https://app.shorproof.dev");
    expect(pre.headers.get("access-control-allow-methods")).toBe("GET");
    const post = await fetch(`${url}/leaves`, { method: "POST", body: "{}" });
    expect(post.status).toBe(405);
    expect(post.headers.get("access-control-allow-origin")).toBe("https://app.shorproof.dev");
    expect((await fetch(`${url}/nope`)).status).toBe(404);
  });

  it("pages leaves and nullifiers in the SDK's wire format; full pages are cacheable", async () => {
    const { url } = await setup();
    const a = await fetch(`${url}/leaves?from=3&limit=2`);
    expect(a.headers.get("cache-control")).toBe("public, max-age=300");
    const pa = (await a.json()) as LeavesPage;
    expect(pa.from).toBe(3);
    expect(pa.next).toBe(5);
    expect(pa.leaves[0]!.ct.length).toBeGreaterThan(2);
    expect(pa.leaves[0]!.cm).toMatch(/^0x[0-9a-f]{64}$/);
    expect(pa.leaves[1]).toMatchObject({ ct: "0x", swap: { amountIn: "4", amountOut: "3", fee: "1", ticket: "0x6f" } });
    const b = await fetch(`${url}/leaves?from=8&limit=500`);
    expect(b.headers.get("cache-control")).toBe("no-store");
    expect(((await b.json()) as LeavesPage).next).toBeNull();
    const n = (await (await fetch(`${url}/nullifiers`)).json()) as NullifiersPage;
    expect(n.nullifiers).toHaveLength(6);
    expect(n.nullifiers[1]).toBe(`0x${(999).toString(16).padStart(64, "0")}`);
    for (const q of ["from=-1", "limit=0", "from=x"]) expect((await fetch(`${url}/leaves?${q}`)).status).toBe(400);
  });

  it("serves only published data", async () => {
    const { url, syncer } = await setup();
    syncer.state.apply([{ block: 19n, logIndex: 0, firstLeaf: 9, leaves: [{ cm: 5n, ct: "0x" }], nullifiers: [1n] }], 19n);
    const info = (await (await fetch(`${url}/info`)).json()) as IndexerInfo;
    expect(info.leafCount).toBe(9);
    expect(((await (await fetch(`${url}/leaves?from=9`)).json()) as LeavesPage).leaves).toEqual([]);
    expect(((await (await fetch(`${url}/nullifiers?from=6`)).json()) as NullifiersPage).nullifiers).toEqual([]);
  });

  it("/health fails and /info says stale when the last good sync is old", async () => {
    const { url, syncer } = await setup();
    expect((await fetch(`${url}/health`)).status).toBe(200);
    syncer.lastSuccess = Date.now() - 120_000;
    expect((await fetch(`${url}/health`)).status).toBe(503);
    expect(((await (await fetch(`${url}/info`)).json()) as IndexerInfo).stale).toBe(true);
  });
});
