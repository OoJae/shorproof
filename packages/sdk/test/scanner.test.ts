import { describe, expect, it } from "vitest";
import { kemKeyPairFromSeed } from "../src/crypto/kem";
import { type Note, assetField, deriveKeys, noteCommitment, nullifier } from "../src/notes";
import { NoteScanner, balances, sealOpening, tryOpen } from "../src/scanner";
import { MerkleTree } from "../src/tree";

const TSLA = assetField("0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E");
const me = { spend: deriveKeys(11n), kem: kemKeyPairFromSeed(new Uint8Array(32).fill(1)) };
const other = { spend: deriveKeys(22n), kem: kemKeyPairFromSeed(new Uint8Array(32).fill(2)) };

const note = (owner: typeof me, value: bigint, rho: bigint): Note => ({
  npk: owner.spend.npk,
  asset: TSLA,
  value,
  rho,
  policyHash: 0n,
});
const leaf = (owner: typeof me, n: Note) => {
  const cm = noteCommitment(n);
  return { cm, ct: sealOpening(owner.kem.publicKey, n, cm) };
};
const keys = (o: typeof me) => ({ npk: o.spend.npk, nk: o.spend.nk, kemSecretKey: o.kem.secretKey });

describe("note openings", () => {
  it("round-trips for the owner and rejects everyone else", () => {
    const n = note(me, 5n * 10n ** 17n, 123n);
    const { cm, ct } = leaf(me, n);
    expect(tryOpen(me.kem.secretKey, me.spend.npk, ct, cm)).toEqual(n);
    expect(tryOpen(other.kem.secretKey, other.spend.npk, ct, cm)).toBeNull();
  });

  it("rejects a ciphertext replayed under a different commitment", () => {
    const { ct } = leaf(me, note(me, 1n, 1n));
    expect(tryOpen(me.kem.secretKey, me.spend.npk, ct, noteCommitment(note(me, 2n, 1n)))).toBeNull();
  });

  it("rejects an opening sealed to our KEM key but for someone else's npk", () => {
    const n = note(other, 7n, 9n); // commitment uses other's npk
    const cm = noteCommitment(n);
    const ct = sealOpening(me.kem.publicKey, n, cm);
    expect(tryOpen(me.kem.secretKey, me.spend.npk, ct, cm)).toBeNull();
  });
});

describe("NoteScanner", () => {
  const leaves = [
    leaf(me, note(me, 100n, 1n)),
    leaf(other, note(other, 50n, 2n)),
    leaf(me, note(me, 0n, 3n)), // zero-value change note
    leaf(me, note(me, 25n, 4n)),
  ];

  it("rebuilds the same tree as a direct insert and finds only our notes", () => {
    const s = new NoteScanner(keys(me));
    s.ingest(0, leaves.slice(0, 2));
    s.ingest(2, leaves.slice(2));
    const ref = new MerkleTree();
    for (const l of leaves) ref.insert(l.cm);
    expect(s.tree.root()).toBe(ref.root());
    expect(s.owned().map((o) => o.position)).toEqual([0, 2, 3]);
    expect(s.owned()[0]!.nullifier).toBe(nullifier(me.spend.nk, leaves[0]!.cm, 0));
  });

  it("refuses a page that doesn't start where the tree ends", () => {
    const s = new NoteScanner(keys(me));
    s.ingest(0, leaves.slice(0, 1));
    expect(() => s.ingest(2, leaves.slice(2))).toThrow(/leaf gap/);
  });

  it("drops spent and zero-value notes from the balance", () => {
    const s = new NoteScanner(keys(me));
    s.ingest(0, leaves);
    const spent = new Set([s.owned()[0]!.nullifier]);
    const unspent = s.unspent(spent);
    expect(unspent.map((o) => o.position)).toEqual([3]);
    expect(balances(unspent).get("0xc9f9c86933092bbbfff3ccb4b105a4a94bf3bd4e")).toBe(25n);
  });
});
