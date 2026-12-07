/**
 * Keys, notes, commitments and nullifiers. They must match circuits/lib exactly; the shared
 * vectors in vectors/shorproof-v1.json enforce that.
 *
 *   auth = P2(T_AUTH, sk)   nk = P2(T_NK, sk)   npk = P2(T_NPK, auth)
 *   partial = P2(T_PNOTE, npk, rho, policy_hash)
 *   cm      = P2(T_CM, partial, asset, value)
 *   nf      = P2(T_NF, nk, cm, position)
 */
import { FIELD_MODULUS, poseidon2Hash } from "./crypto/poseidon2";

export const DOMAIN = {
  AUTH: 0x53500001n,
  NK: 0x53500002n,
  NPK: 0x53500003n,
  CM: 0x53500004n,
  NF: 0x53500005n,
  NODE: 0x53500006n,
  PNOTE: 0x53500007n,
  POLICY: 0x53500008n,
  PARAMS: 0x53500009n,
  TICKET: 0x5350000an,
  SWAP_RHO: 0x5350000bn,
  SWAP_HINT: 0x5350000cn,
} as const;

export const MAX_VALUE = (1n << 128n) - 1n;

export interface SpendingKeys {
  sk: bigint;
  auth: bigint;
  nk: bigint;
  npk: bigint;
}

export interface Note {
  npk: bigint;
  asset: bigint;
  value: bigint;
  rho: bigint;
  policyHash: bigint;
}

export function deriveKeys(sk: bigint): SpendingKeys {
  const auth = poseidon2Hash([DOMAIN.AUTH, sk]);
  return {
    sk,
    auth,
    nk: poseidon2Hash([DOMAIN.NK, sk]),
    npk: poseidon2Hash([DOMAIN.NPK, auth]),
  };
}

export const partialCommitment = (npk: bigint, rho: bigint, policyHash: bigint): bigint =>
  poseidon2Hash([DOMAIN.PNOTE, npk, rho, policyHash]);

export function completeCommitment(partial: bigint, asset: bigint, value: bigint): bigint {
  if (value < 0n || value > MAX_VALUE) throw new Error("note value must fit in u128");
  return poseidon2Hash([DOMAIN.CM, partial, asset, value]);
}

export const noteCommitment = (n: Note): bigint =>
  completeCommitment(partialCommitment(n.npk, n.rho, n.policyHash), n.asset, n.value);

export const nullifier = (nk: bigint, cm: bigint, position: number | bigint): bigint =>
  poseidon2Hash([DOMAIN.NF, nk, cm, BigInt(position)]);

/** Randomness of a swap's outputs (i = 0 change, 1 output); the swap circuit enforces it. */
export const swapRho = (nk: bigint, nf0: bigint, i: 0 | 1): bigint =>
  poseidon2Hash([DOMAIN.SWAP_RHO, nk, nf0, BigInt(i)]);

/** Pad for a swap's published change value: change_hint = change_value + mask (mod p). */
export const swapHintMask = (nk: bigint, nf0: bigint): bigint => poseidon2Hash([DOMAIN.SWAP_HINT, nk, nf0]);

/** An EVM address as a field element (what the circuit's `asset` public input holds). */
export const assetField = (address: string): bigint => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error(`bad address: ${address}`);
  return BigInt(address);
};

/** Uniform random field element (rejection sampling, no modulo bias). */
export function randomField(): bigint {
  const buf = new Uint8Array(32);
  for (;;) {
    crypto.getRandomValues(buf);
    buf[0]! &= 0x3f; // < 2^254, then reject >= p (~25% of draws)
    const x = BigInt("0x" + Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join(""));
    if (x < FIELD_MODULUS) return x;
  }
}
