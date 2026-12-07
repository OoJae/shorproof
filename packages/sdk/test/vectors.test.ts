import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MerkleTree,
  completeCommitment,
  deriveKeys,
  hashNode,
  nullifier,
  partialCommitment,
  permute,
  poseidon2Hash,
  zeroHashes,
} from "../src";

const V = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../vectors/shorproof-v1.json", import.meta.url)), "utf8"),
);
const b = (x: string) => BigInt(x);

describe("cross-language vectors (vectors/shorproof-v1.json)", () => {
  it("permutation", () => {
    expect(permute(V.permutation.input.map(b))).toEqual(V.permutation.output.map(b));
  });

  it("sponge hash for lengths 2, 3, 4, 6", () => {
    for (const h of V.hash) expect(poseidon2Hash(h.input.map(b))).toBe(b(h.output));
  });

  it("keys, partial note, commitment, nullifier", () => {
    const n = V.note;
    const k = deriveKeys(b(n.sk));
    expect(k.auth).toBe(b(n.auth));
    expect(k.nk).toBe(b(n.nk));
    expect(k.npk).toBe(b(n.npk));
    const part = partialCommitment(k.npk, b(n.rho), b(n.policy_hash));
    expect(part).toBe(b(n.partial));
    const cm = completeCommitment(part, b(n.asset), b(n.value));
    expect(cm).toBe(b(n.cm));
    expect(nullifier(k.nk, cm, n.position)).toBe(b(n.nullifier));
  });

  it("merkle nodes, zero hashes, incremental roots and paths", () => {
    expect(hashNode(b(V.node.left), b(V.node.right))).toBe(b(V.node.output));
    expect(zeroHashes()).toEqual(V.zeros.map(b));
    const t = new MerkleTree();
    expect(t.root()).toBe(b(V.zeros[32]));
    V.tree.leaves.forEach((leaf: string, i: number) => {
      t.insert(b(leaf));
      expect(t.root()).toBe(b(V.tree.roots_after_each_insert[i]));
    });
    // every path must reproduce the root
    for (let i = 0; i < t.size; i++) {
      let node = t.leaf(i)!;
      t.path(i).forEach((sib, d) => {
        node = ((i >> d) & 1) === 0 ? hashNode(node, sib) : hashNode(sib, node);
      });
      expect(node).toBe(t.root());
    }
  });

  it("rejects non-canonical field elements", () => {
    expect(() => poseidon2Hash([1n << 255n])).toThrow();
  });
});
