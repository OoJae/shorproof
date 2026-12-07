import { describe, expect, it } from "vitest";
import type { PublicClient } from "viem";
import { LEGACY_POOL_V1, accountFromEntropy, addressOf } from "../src/account";
import { RpcBehindError, syncFromChain } from "../src/chainSync";
import { type Note, noteCommitment, nullifier, randomField } from "../src/notes";
import { NoteScanner, sealOpening, swapFromWire, swapToWire, type SwapLeafInfo } from "../src/scanner";
import { swapChangeHint, swapOutputs } from "../src/swap";
import { FIELD_MODULUS } from "../src/crypto/poseidon2";
import { bytesToHex } from "../src/joinsplit";
import { MerkleTree } from "../src/tree";

const POOL = "0x88142Abade2578a45Ff5dBC20FdD46F530a0af8c" as const;
const me = accountFromEntropy(new Uint8Array(32).fill(1), LEGACY_POOL_V1);
const other = accountFromEntropy(new Uint8Array(32).fill(2), LEGACY_POOL_V1);
const asset = 0xc9f9c86933092bbbfff3ccb4b105a4a94bf3bd4en;

type Log = { eventName: "Shielded" | "Transacted" | "Swapped"; blockNumber: bigint; logIndex: number; args: Record<string, unknown> };

/** A pool history: who owns each leaf, plus the logs a real Pool would emit. */
function history() {
  const tree = new MerkleTree();
  const logs: Log[] = [];
  const mine: { cm: bigint; position: number }[] = [];
  const note = (owner: typeof me, value: bigint): Note => ({ npk: owner.spend.npk, asset, value, rho: randomField(), policyHash: 0n });
  const ct = (owner: typeof me, n: Note) => bytesToHex(sealOpening(addressOf(owner).kemPublicKey, n, noteCommitment(n)));

  // block 10: someone else shields; block 11: I shield; block 12: a joinsplit with one output to me.
  const n0 = note(other, 5n);
  logs.push({ eventName: "Shielded", blockNumber: 10n, logIndex: 0, args: { leafIndex: 0n, commitment: noteCommitment(n0), encryptedNote: ct(other, n0) } });
  tree.insert(noteCommitment(n0));
  const n1 = note(me, 7n);
  logs.push({ eventName: "Shielded", blockNumber: 11n, logIndex: 3, args: { leafIndex: 1n, commitment: noteCommitment(n1), encryptedNote: ct(me, n1) } });
  mine.push({ cm: noteCommitment(n1), position: tree.insert(noteCommitment(n1)) });
  const [a, b] = [note(me, 2n), note(other, 3n)];
  const spentNf = nullifier(other.spend.nk, noteCommitment(n0), 0);
  logs.push({
    eventName: "Transacted",
    blockNumber: 12n,
    logIndex: 1,
    args: {
      firstLeafIndex: 2n,
      nullifiers: [spentNf, 999n],
      commitments: [noteCommitment(a), noteCommitment(b)],
      encryptedOutputs: [ct(me, a), ct(other, b)],
    },
  });
  mine.push({ cm: noteCommitment(a), position: tree.insert(noteCommitment(a)) });
  tree.insert(noteCommitment(b));
  return { tree, logs, mine, spentNf };
}

function fakeClient(logs: Log[], head: bigint, root: bigint): PublicClient {
  return {
    getBlockNumber: async () => head,
    getContractEvents: async ({ eventName, fromBlock, toBlock }: { eventName: string; fromBlock: bigint; toBlock: bigint }) =>
      // Deliberately newest-first: the sync must sort by (block, logIndex) itself.
      logs.filter((l) => l.eventName === eventName && l.blockNumber >= fromBlock && l.blockNumber <= toBlock).reverse(),
    readContract: async () => root,
  } as unknown as PublicClient;
}

const scanner = () => new NoteScanner({ npk: me.spend.npk, nk: me.spend.nk, kemSecretKey: me.kem.secretKey });

describe("syncFromChain", () => {
  it("rebuilds the tree, finds my notes and learns spends from logs alone", async () => {
    const h = history();
    const s = scanner();
    const spent = new Set<bigint>();
    const cur = await syncFromChain(fakeClient(h.logs, 20n, h.tree.root()), POOL, { deployBlock: 5n }, s, spent, { chunk: 4n });
    expect(cur).toEqual({ nextBlock: 21n, syncedBlock: 20n, root: h.tree.root() });
    expect(s.tree.root()).toBe(h.tree.root());
    expect(s.owned().map((o) => [o.cm, o.position])).toEqual(h.mine.map((m) => [m.cm, m.position]));
    expect(spent.has(h.spentNf)).toBe(true);
    expect(s.unspent(spent).map((o) => o.note.value)).toEqual([7n, 2n]);
  });

  it("is incremental: a second call reads only new blocks", async () => {
    const h = history();
    const s = scanner();
    const spent = new Set<bigint>();
    const firstRoot = (() => {
      const t = new MerkleTree();
      t.insert(h.logs[0]!.args.commitment as bigint);
      return t.root();
    })();
    const c1 = await syncFromChain(fakeClient(h.logs, 10n, firstRoot), POOL, { deployBlock: 5n }, s, spent);
    expect(s.tree.size).toBe(1);
    await syncFromChain(fakeClient(h.logs, 20n, h.tree.root()), POOL, c1, s, spent);
    expect(s.tree.size).toBe(4);
    expect(s.owned()).toHaveLength(2);
  });

  it("refuses a view whose root doesn't match the chain", async () => {
    const h = history();
    await expect(syncFromChain(fakeClient(h.logs, 20n, 12345n), POOL, { deployBlock: 5n }, scanner(), new Set())).rejects.toThrow(/does not match/);
  });

  it("refuses a gap in leaf positions (a withheld log)", async () => {
    const h = history();
    const withheld = h.logs.filter((l) => l.blockNumber !== 11n);
    await expect(syncFromChain(fakeClient(withheld, 20n, h.tree.root()), POOL, { deployBlock: 5n }, scanner(), new Set())).rejects.toThrow(/leaf gap/);
  });

  it("waits for a lagging RPC instead of reporting a stale balance", async () => {
    const h = history();
    await expect(
      syncFromChain(fakeClient(h.logs, 11n, h.tree.root()), POOL, { deployBlock: 5n }, scanner(), new Set(), { minBlock: 12n }),
    ).rejects.toBeInstanceOf(RpcBehindError);
  });
});

describe("syncFromChain with swaps (Pool v2)", () => {
  const assetOut = 0x71178bac73cbeb415514eb542a8995b82669778dn;
  const tokenIn = `0x${asset.toString(16).padStart(40, "0")}`;
  const tokenOut = `0x${assetOut.toString(16).padStart(40, "0")}`;

  /** A Swapped log exactly as viem decodes Pool v2's event. */
  function swapLog(block: bigint, first: number, nfs: [bigint, bigint], changeCm: bigint, hint: bigint, outCm: bigint, amountIn: bigint, amountOut: bigint, fee: bigint, ticket: bigint): Log {
    return {
      eventName: "Swapped",
      blockNumber: block,
      logIndex: 0,
      args: {
        firstLeafIndex: BigInt(first),
        tokenIn,
        tokenOut,
        swap: { nullifiers: nfs, changeCommitment: changeCm, changeHint: hint, outCommitment: outCm, amountIn, amountOut, relayer: POOL, fee, ticket, routeId: "0x00" },
      },
    };
  }

  /**
   * Leaf 0: my 7-unit note. Leaf 1: a note under my key I never saw (value 1000, no usable
   * ciphertext), as a misbehaving agent would add. Block 12 swaps both (amount 4, fee 1): change
   * 1002 at leaf 2, output 3 at leaf 3. Block 13 swaps the change again. Block 14 is someone
   * else's swap.
   */
  function swapHistory() {
    const tree = new MerkleTree();
    const logs: Log[] = [];
    const mineNote: Note = { npk: me.spend.npk, asset, value: 7n, rho: randomField(), policyHash: 0n };
    const hidden: Note = { npk: me.spend.npk, asset, value: 1000n, rho: randomField(), policyHash: 0n };
    const cm0 = noteCommitment(mineNote);
    const cm1 = noteCommitment(hidden);
    logs.push({ eventName: "Shielded", blockNumber: 10n, logIndex: 0, args: { leafIndex: 0n, commitment: cm0, encryptedNote: bytesToHex(sealOpening(addressOf(me).kemPublicKey, mineNote, cm0)) } });
    logs.push({ eventName: "Shielded", blockNumber: 11n, logIndex: 0, args: { leafIndex: 1n, commitment: cm1, encryptedNote: "0x" } });
    tree.insert(cm0);
    tree.insert(cm1);

    const nf0 = nullifier(me.spend.nk, cm0, 0);
    const nf1 = nullifier(me.spend.nk, cm1, 1);
    const change1 = 7n + 1000n - 4n - 1n;
    const o1 = swapOutputs(me.spend, nf0, 0n, asset, change1, assetOut, 3n);
    logs.push(swapLog(12n, 2, [nf0, nf1], noteCommitment(o1.change), swapChangeHint(me.spend.nk, nf0, change1), noteCommitment(o1.out), 4n, 3n, 1n, 111n));
    tree.insert(noteCommitment(o1.change));
    tree.insert(noteCommitment(o1.out));

    // Spend the change (leaf 2) with a zero-value padding input.
    const nf2 = nullifier(me.spend.nk, noteCommitment(o1.change), 2);
    const change2 = change1 - 500n - 2n;
    const o2 = swapOutputs(me.spend, nf2, 0n, asset, change2, assetOut, 490n);
    logs.push(swapLog(13n, 4, [nf2, 424242n], noteCommitment(o2.change), swapChangeHint(me.spend.nk, nf2, change2), noteCommitment(o2.out), 500n, 490n, 2n, 222n));
    tree.insert(noteCommitment(o2.change));
    tree.insert(noteCommitment(o2.out));

    // Someone else's swap.
    const nfX = nullifier(other.spend.nk, 77n, 9);
    const oX = swapOutputs(other.spend, nfX, 0n, asset, 5n, assetOut, 6n);
    logs.push(swapLog(14n, 6, [nfX, 1n], noteCommitment(oX.change), swapChangeHint(other.spend.nk, nfX, 5n), noteCommitment(oX.out), 1n, 6n, 0n, 333n));
    tree.insert(noteCommitment(oX.change));
    tree.insert(noteCommitment(oX.out));
    return { tree, logs, nf0, nf1, nf2 };
  }

  it("rebuilds my swap outputs, even next to an input I never saw, and follows chained swaps", async () => {
    const h = swapHistory();
    const s = scanner();
    const spent = new Set<bigint>();
    await syncFromChain(fakeClient(h.logs, 20n, h.tree.root()), POOL, { deployBlock: 5n }, s, spent);
    expect(s.tree.root()).toBe(h.tree.root());
    expect(s.owned().map((o) => [o.position, o.note.value])).toEqual([
      [0, 7n],
      [2, 1002n], // change: recovered from the hint, not from the inputs
      [3, 3n],
      [4, 500n],
      [5, 490n],
    ]);
    for (const nf of [h.nf0, h.nf1, h.nf2]) expect(spent.has(nf)).toBe(true);
    expect(s.unspent(spent).map((o) => o.position)).toEqual([3, 4, 5]);
    expect([...s.usedTickets]).toEqual([111n, 222n, 333n]);
  });

  /** A scanner that has ingested the two shields of swapHistory(), plus block 12's real swap record. */
  function beforeFirstSwap() {
    const h = swapHistory();
    const s = scanner();
    const shield = h.logs[0]!.args;
    s.ingest(0, [{ cm: shield.commitment as bigint, ct: Uint8Array.from(Buffer.from((shield.encryptedNote as string).slice(2), "hex")) }]);
    s.ingest(1, [{ cm: h.logs[1]!.args.commitment as bigint }]);
    const r = h.logs[2]!.args.swap as { changeCommitment: bigint; outCommitment: bigint; changeHint: bigint; ticket: bigint };
    const real: SwapLeafInfo = { nullifiers: [h.nf0, h.nf1], changeHint: r.changeHint, assetIn: asset, assetOut, amountIn: 4n, amountOut: 3n, fee: 1n, ticket: r.ticket };
    return { h, s, r, real };
  }

  it("ignores swap data that doesn't reproduce the on-chain commitments", () => {
    for (const forge of [
      (x: SwapLeafInfo): SwapLeafInfo => ({ ...x, changeHint: x.changeHint + 1n, amountOut: 4n }),
      (x: SwapLeafInfo): SwapLeafInfo => ({ ...x, changeHint: x.changeHint + 1n, amountOut: 2n ** 200n }),
    ]) {
      const { s, r, real } = beforeFirstSwap();
      const forged = forge(real);
      s.ingest(2, [
        { cm: r.changeCommitment, swap: forged },
        { cm: r.outCommitment, swap: forged },
      ]);
      expect(s.owned().map((o) => o.position)).toEqual([0]);
    }
  });

  it("refuses out-of-range swap data before touching the tree, so a retry still finds the note", () => {
    const { s, r, real } = beforeFirstSwap();
    for (const bad of [
      { ...real, nullifiers: [real.nullifiers[0] + FIELD_MODULUS, real.nullifiers[1]] as const },
      { ...real, changeHint: real.changeHint + FIELD_MODULUS },
      { ...real, assetOut: 1n << 160n },
      { ...real, amountOut: -1n },
    ]) {
      expect(() => s.ingest(2, [{ cm: r.changeCommitment, swap: bad }])).toThrow(/out of range/);
      expect(s.tree.size).toBe(2);
    }
    s.ingest(2, [
      { cm: r.changeCommitment, swap: real },
      { cm: r.outCommitment, swap: real },
    ]);
    expect(s.owned().map((o) => [o.position, o.note.value])).toEqual([
      [0, 7n],
      [2, 1002n],
      [3, 3n],
    ]);
  });

  it("only accepts the change note at the first leaf and the output at the second", () => {
    const { s, r, real } = beforeFirstSwap();
    s.ingest(2, [
      { cm: r.outCommitment, swap: real },
      { cm: r.changeCommitment, swap: real },
    ]);
    // Reordered: neither note sits where the Pool put it, so neither is accepted.
    expect(s.owned().map((o) => o.position)).toEqual([0]);
  });

  it("refuses a swap whose two leaves disagree, or that is cut short by another leaf", () => {
    const a = beforeFirstSwap();
    expect(() =>
      a.s.ingest(2, [
        { cm: a.r.changeCommitment, swap: a.real },
        { cm: a.r.outCommitment, swap: { ...a.real, amountOut: 4n } },
      ]),
    ).toThrow(/differs from its change leaf/);
    expect(a.s.tree.size).toBe(3);

    const b = beforeFirstSwap();
    b.s.ingest(2, [{ cm: b.r.changeCommitment, swap: b.real }]); // page ends mid-swap: fine
    expect(() => b.s.ingest(3, [{ cm: 5n, ct: new Uint8Array() }])).toThrow(/expected the output leaf/);
    b.s.ingest(3, [{ cm: b.r.outCommitment, swap: b.real }]);
    expect(b.s.owned().map((o) => o.position)).toEqual([0, 2, 3]);
  });

  it("swap data round-trips through the indexer wire format", () => {
    const info: SwapLeafInfo = { nullifiers: [1n, 2n], changeHint: 3n, assetIn: asset, assetOut, amountIn: 4n, amountOut: 5n, fee: 6n, ticket: 7n };
    expect(swapFromWire(JSON.parse(JSON.stringify(swapToWire(info))))).toEqual(info);
  });
});
