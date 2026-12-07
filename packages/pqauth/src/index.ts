/**
 * Hash-based signatures for PQAuthorizer (contracts/src/gov/PQAuthorizer.sol, docs/PQAUTH.md).
 *
 * WOTS with w = 16 over keccak256: a 256-bit digest becomes 64 base-16 digits plus a 3-digit
 * checksum, and each digit d is revealed as step d of a 15-step hash chain. Every hash is
 * domain-separated by (public seed, key index, chain, step), so hashes from different keys or
 * positions can't be swapped for each other. 2^height one-time keys sit under one Merkle root.
 *
 * A key index signs ONE message ever. Two messages under one index leak enough to forge a third.
 * The signer state (cli.ts) enforces that; this module doesn't remember anything.
 */
import { concat, encodeAbiParameters, type Hex, keccak256, toBytes, toHex } from "viem";

export const LEN = 67;
export const MAX_HEIGHT = 20;
export const DOMAIN: Hex = keccak256(toBytes("shorproof/pqauth/v1"));

const u32 = (n: number): Uint8Array => {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error("index out of range");
  return new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
};
const u8 = (n: number): Uint8Array => new Uint8Array([n]);
const h = (...parts: (Uint8Array | Hex)[]): Hex => keccak256(concat(parts.map((p) => (typeof p === "string" ? toBytes(p) : p))));

/** The public seed for `seed` (one-way). */
export const pubSeedOf = (seed: Uint8Array): Hex => h(toBytes("shorproof/pqauth/pub-seed"), checkSeed(seed));

function checkSeed(seed: Uint8Array): Uint8Array {
  if (seed.length !== 32) throw new Error("the secret seed is 32 bytes");
  return seed;
}

/** Start of chain j of key i. Secret. */
const chainStart = (seed: Uint8Array, i: number, j: number): Hex => h(toBytes("shorproof/pqauth/sk"), seed, u32(i), u8(j));

/** x_{s+1} = keccak256(0x01 ‖ pubSeed ‖ u32 i ‖ u8 j ‖ u8 s ‖ x_s), steps from..to-1. Mirrors PQAuthorizer._chain. */
export function chain(pubSeed: Hex, i: number, j: number, from: number, to: number, x: Hex): Hex {
  let out = x;
  for (let s = from; s < to; s++) out = h(u8(1), pubSeed, u32(i), u8(j), u8(s), out);
  return out;
}

/** The 67 base-16 digits a key reveals for `digest`: 64 message digits, then the 3-digit checksum. */
export function digits(digest: Hex): number[] {
  const nibbles = digest.slice(2).split("").map((c) => Number.parseInt(c, 16));
  if (nibbles.length !== 64) throw new Error("digest must be 32 bytes");
  const checksum = nibbles.reduce((s, d) => s + (15 - d), 0);
  return [...nibbles, (checksum >> 8) & 15, (checksum >> 4) & 15, checksum & 15];
}

/** Leaf of key i: the 67 chain tops compressed. Mirrors PQAuthorizer.wotsLeaf's last step. */
export const leafFromTops = (pubSeed: Hex, i: number, tops: Hex[]): Hex => h(u8(2), pubSeed, u32(i), ...tops);

export function leaf(seed: Uint8Array, pubSeed: Hex, i: number): Hex {
  const tops = Array.from({ length: LEN }, (_, j) => chain(pubSeed, i, j, 0, 15, chainStart(seed, i, j)));
  return leafFromTops(pubSeed, i, tops);
}

/** Inner node at `level` (1 = just above the leaves) and position `k` on that level. */
export const node = (pubSeed: Hex, level: number, k: number, left: Hex, right: Hex): Hex => h(u8(3), pubSeed, u8(level), u32(k), left, right);

export interface PublicTree {
  height: number;
  pubSeed: Hex;
  root: Hex;
  /** Every leaf (public), so signing needs no tree rebuild. */
  leaves: Hex[];
}

/** All 2^height leaves and the root. About 1,000 hashes per key: height 10 takes seconds. */
export function buildTree(seed: Uint8Array, height: number): PublicTree {
  if (!Number.isInteger(height) || height < 1 || height > MAX_HEIGHT) throw new Error(`height must be 1 to ${MAX_HEIGHT}`);
  const pubSeed = pubSeedOf(seed);
  const leaves = Array.from({ length: 2 ** height }, (_, i) => leaf(seed, pubSeed, i));
  return { height, pubSeed, root: rootOf(pubSeed, leaves), leaves };
}

function levels(pubSeed: Hex, leaves: Hex[]): Hex[][] {
  const out: Hex[][] = [leaves];
  while (out[out.length - 1]!.length > 1) {
    const prev = out[out.length - 1]!;
    const next: Hex[] = [];
    for (let k = 0; k < prev.length / 2; k++) next.push(node(pubSeed, out.length, k, prev[2 * k]!, prev[2 * k + 1]!));
    out.push(next);
  }
  return out;
}

export const rootOf = (pubSeed: Hex, leaves: Hex[]): Hex => levels(pubSeed, leaves).at(-1)![0]!;

/** Sibling path for leaf `i`, leaf level first. */
export function authPath(tree: PublicTree, i: number): Hex[] {
  const lv = levels(tree.pubSeed, tree.leaves);
  const path: Hex[] = [];
  let k = i;
  for (let l = 0; l < tree.height; l++) {
    path.push(lv[l]![k ^ 1]!);
    k >>= 1;
  }
  return path;
}

/** Mirrors PQAuthorizer.rootFrom. */
export function rootFrom(pubSeed: Hex, leafHash: Hex, i: number, path: Hex[]): Hex {
  let n = leafHash;
  let k = i;
  path.forEach((sib, l) => {
    const [left, right] = (k & 1) === 0 ? [n, sib] : [sib, n];
    k >>= 1;
    n = node(pubSeed, l + 1, k, left, right);
  });
  return n;
}

/** Key i's one-time signature of `digest`. Never call twice for one i with different digests. */
export function signDigest(seed: Uint8Array, i: number, digest: Hex): Hex[] {
  const pubSeed = pubSeedOf(seed);
  return digits(digest).map((d, j) => chain(pubSeed, i, j, 0, d, chainStart(seed, i, j)));
}

/** The leaf a signature implies (completes each chain to step 15). Mirrors PQAuthorizer.wotsLeaf. */
export function leafFromSignature(pubSeed: Hex, i: number, digest: Hex, sig: Hex[]): Hex {
  if (sig.length !== LEN) throw new Error(`a signature has ${LEN} values`);
  const tops = digits(digest).map((d, j) => chain(pubSeed, i, j, d, 15, sig[j]!));
  return leafFromTops(pubSeed, i, tops);
}

export interface Action {
  chainId: bigint;
  authorizer: Hex;
  /** The authorizer's current root (bound into the message, so a rotation voids old signatures). */
  root: Hex;
  index: bigint;
  deadline: bigint;
  target: Hex;
  value: bigint;
  data: Hex;
}

/** Mirrors PQAuthorizer.messageDigest. */
export function messageDigest(a: Action): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
        { type: "bytes32" },
        { type: "uint64" },
        { type: "uint64" },
        { type: "address" },
        { type: "uint256" },
        { type: "bytes32" },
      ],
      [DOMAIN, a.chainId, a.authorizer, a.root, a.index, a.deadline, a.target, a.value, keccak256(a.data)],
    ),
  );
}

export const randomSeed = (): Uint8Array => crypto.getRandomValues(new Uint8Array(32));
export const seedHex = (seed: Uint8Array): Hex => toHex(seed);
