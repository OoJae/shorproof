import { describe, expect, it } from "vitest";
import type { PublicClient } from "viem";
import { accountFromEntropy, addressOf } from "../src/account";
import { RpcBehindError, syncFromChain } from "../src/chainSync";
import { type Note, noteCommitment, nullifier, randomField } from "../src/notes";
import { NoteScanner, sealOpening } from "../src/scanner";
import { bytesToHex } from "../src/joinsplit";
import { MerkleTree } from "../src/tree";

const POOL = "0x88142Abade2578a45Ff5dBC20FdD46F530a0af8c" as const;
const me = accountFromEntropy(new Uint8Array(32).fill(1), "testnet");
const other = accountFromEntropy(new Uint8Array(32).fill(2), "testnet");
const asset = 0xc9f9c86933092bbbfff3ccb4b105a4a94bf3bd4en;

type Log = { eventName: "Shielded" | "Transacted"; blockNumber: bigint; logIndex: number; args: Record<string, unknown> };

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
