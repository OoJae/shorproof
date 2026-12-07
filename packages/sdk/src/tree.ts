/**
 * Append-only Poseidon2 Merkle tree (depth 32), the client mirror of the Pool's on-chain tree.
 * Nodes: P2(T_NODE, left, right). Empty leaf = 0. Clients rebuild it from Pool events and
 * never ask a server for a single path (that would reveal which note they own).
 */
import { poseidon2Hash } from "./crypto/poseidon2";
import { DOMAIN } from "./notes";

export const TREE_DEPTH = 32;

export const hashNode = (left: bigint, right: bigint): bigint => poseidon2Hash([DOMAIN.NODE, left, right]);

let zerosCache: bigint[] | undefined;
/** zeros[i] = root of an empty subtree of height i; zeros[32] = empty-tree root. */
export function zeroHashes(depth = TREE_DEPTH): bigint[] {
  if (depth === TREE_DEPTH && zerosCache) return zerosCache;
  const z = [0n];
  for (let i = 0; i < depth; i++) z.push(hashNode(z[i]!, z[i]!));
  if (depth === TREE_DEPTH) zerosCache = z;
  return z;
}

export class MerkleTree {
  readonly depth: number;
  private readonly zeros: bigint[];
  /** levels[0] = leaves; levels[d][i] = node at height d, index i (missing = zeros[d]). */
  private readonly levels: bigint[][];

  constructor(depth = TREE_DEPTH) {
    this.depth = depth;
    this.zeros = zeroHashes(depth);
    this.levels = Array.from({ length: depth + 1 }, () => []);
  }

  get size(): number {
    return this.levels[0]!.length;
  }

  insert(leaf: bigint): number {
    const index = this.size;
    if (index >= 2 ** this.depth) throw new Error("tree full");
    this.levels[0]!.push(leaf);
    let i = index;
    let node = leaf;
    for (let d = 0; d < this.depth; d++) {
      const sibling = this.levels[d]![i ^ 1] ?? this.zeros[d]!;
      node = i % 2 === 0 ? hashNode(node, sibling) : hashNode(sibling, node);
      i = Math.floor(i / 2);
      this.levels[d + 1]![i] = node;
    }
    return index;
  }

  root(): bigint {
    return this.levels[this.depth]![0] ?? this.zeros[this.depth]!;
  }

  /** Sibling path for `index`, leaf level first (the circuit's `in_paths[i]`). */
  path(index: number): bigint[] {
    if (index < 0 || index >= this.size) throw new Error(`no leaf at ${index}`);
    const out: bigint[] = [];
    let i = index;
    for (let d = 0; d < this.depth; d++) {
      out.push(this.levels[d]![i ^ 1] ?? this.zeros[d]!);
      i = Math.floor(i / 2);
    }
    return out;
  }

  leaf(index: number): bigint | undefined {
    return this.levels[0]![index];
  }
}
