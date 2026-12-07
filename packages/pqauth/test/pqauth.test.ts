import { describe, expect, it } from "vitest";
import { type Hex, keccak256, toBytes } from "viem";
import { authPath, buildTree, chain, digits, LEN, leafFromSignature, messageDigest, rootFrom, signDigest } from "../src/index";

const seed = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const tree = buildTree(seed, 3);
const action = (index: number, over: Partial<Parameters<typeof messageDigest>[0]> = {}) => ({
  chainId: 46630n,
  authorizer: "0x00000000000000000000000000000000000000aa" as Hex,
  root: tree.root,
  index: BigInt(index),
  deadline: 1n,
  target: "0x00000000000000000000000000000000000000bb" as Hex,
  value: 0n,
  data: "0x1234" as Hex,
  ...over,
});

describe("WOTS + Merkle", () => {
  it("a signature verifies to its leaf and the root", () => {
    for (const i of [0, 3, 7]) {
      const d = messageDigest(action(i));
      const sig = signDigest(seed, i, d);
      expect(sig).toHaveLength(LEN);
      const leaf = leafFromSignature(tree.pubSeed, i, d, sig);
      expect(leaf).toBe(tree.leaves[i]);
      expect(rootFrom(tree.pubSeed, leaf, i, authPath(tree, i))).toBe(tree.root);
    }
  });

  it("the signature doesn't verify for another message, key, or position", () => {
    const d = messageDigest(action(2));
    const sig = signDigest(seed, 2, d);
    expect(leafFromSignature(tree.pubSeed, 2, messageDigest(action(2, { data: "0x1235" })), sig)).not.toBe(tree.leaves[2]);
    expect(leafFromSignature(tree.pubSeed, 3, d, sig)).not.toBe(tree.leaves[3]);
    expect(rootFrom(tree.pubSeed, tree.leaves[2]!, 3, authPath(tree, 2))).not.toBe(tree.root);
  });

  it("binds every field of the action", () => {
    const base = messageDigest(action(1));
    const others = [
      { chainId: 1n },
      { authorizer: "0x00000000000000000000000000000000000000ab" as Hex },
      { root: keccak256(toBytes("other")) },
      { index: 2n },
      { deadline: 2n },
      { target: "0x00000000000000000000000000000000000000bc" as Hex },
      { value: 1n },
      { data: "0x" as Hex },
    ];
    for (const o of others) expect(messageDigest(action(1, o))).not.toBe(base);
  });

  it("the checksum stops a forger from raising message digits from one signature", () => {
    // Raising any message digit (hashing forward) lowers the checksum, which would need a chain
    // value BEFORE the one revealed: unknown without inverting keccak.
    const d = digits(messageDigest(action(4)));
    const sum = d.slice(64).reduce((s, x, k) => s + x * 16 ** (2 - k), 0);
    expect(sum).toBe(d.slice(0, 64).reduce((s, x) => s + (15 - x), 0));
    expect(d).toHaveLength(67);
    expect(Math.max(...d)).toBeLessThanOrEqual(15);
  });

  it("chains compose: step a→b then b→15 equals a→15", () => {
    const x = keccak256(toBytes("x"));
    expect(chain(tree.pubSeed, 1, 2, 0, 15, x)).toBe(chain(tree.pubSeed, 1, 2, 6, 15, chain(tree.pubSeed, 1, 2, 0, 6, x)));
  });
});
