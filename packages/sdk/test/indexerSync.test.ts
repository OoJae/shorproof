import { afterEach, describe, expect, it, vi } from "vitest";
import { kemKeyPairFromSeed } from "../src/crypto/kem";
import { type Note, assetField, deriveKeys, noteCommitment } from "../src/notes";
import {
  type IndexerInfo,
  IndexerBehindError,
  type LeafWire,
  NoteScanner,
  sealOpening,
  settleToWire,
  syncFromIndexer,
} from "../src/scanner";
import { bytesToHex } from "../src/joinsplit";
import { MerkleTree } from "../src/tree";

const POOL = "0xa6b1874d36aa7c0eed8d70191f3686839336acea" as const;
const URL_ = "http://indexer.test";
const TSLA = assetField("0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E");
const me = { spend: deriveKeys(11n), kem: kemKeyPairFromSeed(new Uint8Array(32).fill(1)) };
const scanner = () => new NoteScanner({ npk: me.spend.npk, nk: me.spend.nk, kemSecretKey: me.kem.secretKey });
const hex = (x: bigint) => `0x${x.toString(16)}` as const;

/** Leaves: my shield, a priced settlement output (batch 5), an unpriced one (batch 6). */
function data() {
  const n: Note = { npk: me.spend.npk, asset: TSLA, value: 9n, rho: 77n, policyHash: 0n };
  const cm = noteCommitment(n);
  const leaves: LeafWire[] = [
    { cm: hex(cm), ct: bytesToHex(sealOpening(me.kem.publicKey, n, cm)) },
    { cm: "0x1234", ct: "0x", settle: settleToWire({ batchKey: 5n, slot: 0, num: [1n, 2n], den: [3n, 4n] }) },
    { cm: "0x5678", ct: "0x", settle: settleToWire({ batchKey: 6n, slot: 1, num: [0n, 0n], den: [0n, 0n] }) },
  ];
  const t = new MerkleTree();
  for (const l of leaves) t.insert(BigInt(l.cm));
  const nullifiers = [hex(41n), hex(42n)];
  const info: IndexerInfo = {
    version: "test",
    chainId: 46630,
    pool: POOL,
    deployBlock: "1",
    syncedBlock: "100",
    leafCount: leaves.length,
    nullifierCount: nullifiers.length,
    root: hex(t.root()),
  };
  return { leaves, nullifiers, info };
}

/** A fake indexer behind `fetch`; returns the list of paths asked for. */
function serve(d: ReturnType<typeof data>, tweak: { nullifierPageFrom?: number } = {}) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (u: string) => {
    const url = new URL(u);
    asked.push(url.pathname);
    const from = Number(url.searchParams.get("from") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 500);
    let body: unknown;
    if (url.pathname === "/info") body = d.info;
    else if (url.pathname === "/leaves") {
      const end = Math.min(from + limit, d.info.leafCount);
      body = { from, leaves: d.leaves.slice(from, end), next: end < d.info.leafCount ? end : null };
    } else if (url.pathname === "/nullifiers") {
      const end = Math.min(from + limit, d.nullifiers.length);
      body = { from: tweak.nullifierPageFrom ?? from, nullifiers: d.nullifiers.slice(from, end), next: null };
    } else return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  });
  return asked;
}

afterEach(() => vi.unstubAllGlobals());

describe("syncFromIndexer", () => {
  it("reads every leaf and nullifier, checks the root with the Pool, and marks priced batches", async () => {
    const d = data();
    serve(d);
    const s = scanner();
    const spent = new Set<bigint>();
    const checked: bigint[] = [];
    const { info, nullifiersSeen } = await syncFromIndexer(URL_, s, spent, 0, {
      expect: { chainId: 46630, pool: "0xA6b1874d36aA7C0EED8D70191f3686839336aCEA" },
      isKnownRoot: async (r) => (checked.push(r), true),
    });
    expect(info.leafCount).toBe(3);
    expect(nullifiersSeen).toBe(2);
    expect([...spent]).toEqual([41n, 42n]);
    expect(s.owned().map((o) => [o.position, o.note.value])).toEqual([[0, 9n]]);
    expect(checked).toEqual([s.tree.root()]);
    expect([...s.pricedBatches]).toEqual([5n]);
  });

  it("refuses an indexer for another pool before reading any page", async () => {
    const d = data();
    const asked = serve(d);
    const s = scanner();
    await expect(syncFromIndexer(URL_, s, new Set(), 0, { expect: { chainId: 46630, pool: "0x1c100B54143dAEEEc01D9EEe193f52883B09a2ad" } })).rejects.toThrow(
      /serves pool/,
    );
    expect(asked).toEqual(["/info"]);
    expect(s.tree.size).toBe(0);
  });

  it("throws IndexerBehindError, reading nothing, when the indexer has less than we do", async () => {
    const d = data();
    const asked = serve(d);
    await expect(syncFromIndexer(URL_, scanner(), new Set(), 0, { afterBlock: 100n })).rejects.toBeInstanceOf(IndexerBehindError);
    await expect(syncFromIndexer(URL_, scanner(), new Set(), 3)).rejects.toBeInstanceOf(IndexerBehindError);
    const ahead = scanner();
    ahead.ingest(0, [1n, 2n, 3n, 4n].map((cm) => ({ cm })));
    await expect(syncFromIndexer(URL_, ahead, new Set())).rejects.toBeInstanceOf(IndexerBehindError);
    expect(asked.every((p) => p === "/info")).toBe(true);
  });

  it("rejects a root the Pool doesn't know, and nullifier pages that don't add up", async () => {
    const d = data();
    serve(d);
    await expect(syncFromIndexer(URL_, scanner(), new Set(), 0, { isKnownRoot: async () => false })).rejects.toThrow(/doesn't know/);
    serve(d, { nullifierPageFrom: 1 });
    await expect(syncFromIndexer(URL_, scanner(), new Set())).rejects.toThrow(/nullifier page starts at 1/);
    serve({ ...d, info: { ...d.info, nullifierCount: 2 }, nullifiers: d.nullifiers.slice(0, 1) });
    await expect(syncFromIndexer(URL_, scanner(), new Set())).rejects.toThrow(/number of nullifiers/);
  });
});
