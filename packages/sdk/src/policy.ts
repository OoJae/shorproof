/**
 * Agent policies and epoch tickets, matching circuits/lib/src/policy.nr (docs/SWAP.md).
 *
 *   params_hash = P2(T_PARAMS, assets[4], max_in[4], max_fee[4], routes[4], expiry_epoch, tickets)
 *   policy_hash = P2(T_POLICY, owner_npk, params_hash)
 *   ticket      = P2(T_TICKET, nk, epoch, k)
 */
import { keccak_256 } from "@noble/hashes/sha3.js";
import { FIELD_MODULUS, poseidon2Hash } from "./crypto/poseidon2";
import { DOMAIN, MAX_VALUE } from "./notes";

export const POLICY_SLOTS = 4;
/** Ticket epochs are UTC days, as the Pool counts them (block.timestamp / 1 days). */
export const EPOCH_SECONDS = 86_400n;

export interface AgentPolicy {
  /** Up to 4 entries; each asset's per-swap input cap and relayer-fee cap (raw units). */
  assets: { asset: bigint; maxIn: bigint; maxFee: bigint }[];
  /** Up to 4 allowed routes, as routeField(route bytes). */
  routes: bigint[];
  expiryEpoch: number;
  ticketsPerEpoch: number;
}

const U32 = 2 ** 32;

/** The policy as the circuit's fixed-size slots (empty slots are 0). */
export function policySlots(p: AgentPolicy) {
  if (p.assets.length > POLICY_SLOTS || p.routes.length > POLICY_SLOTS) throw new Error("at most 4 assets and 4 routes");
  if (!Number.isInteger(p.expiryEpoch) || p.expiryEpoch < 0 || p.expiryEpoch >= U32) throw new Error("bad expiry epoch");
  if (!Number.isInteger(p.ticketsPerEpoch) || p.ticketsPerEpoch < 0 || p.ticketsPerEpoch >= U32) throw new Error("bad ticket count");
  const pad = <T>(xs: T[], z: T) => [...xs, ...Array(POLICY_SLOTS - xs.length).fill(z)] as T[];
  for (const a of p.assets) {
    if (a.asset === 0n) throw new Error("asset 0 is the empty slot");
    if (a.maxIn < 0n || a.maxIn > MAX_VALUE || a.maxFee < 0n || a.maxFee > MAX_VALUE) throw new Error("cap out of u128");
  }
  if (p.routes.some((r) => r === 0n)) throw new Error("route 0 is the empty slot");
  return {
    assets: pad(p.assets.map((a) => a.asset), 0n),
    maxIn: pad(p.assets.map((a) => a.maxIn), 0n),
    maxFee: pad(p.assets.map((a) => a.maxFee), 0n),
    routes: pad(p.routes, 0n),
    expiryEpoch: p.expiryEpoch,
    ticketsPerEpoch: p.ticketsPerEpoch,
  };
}

export function paramsHash(p: AgentPolicy): bigint {
  const s = policySlots(p);
  return poseidon2Hash([
    DOMAIN.PARAMS,
    ...s.assets,
    ...s.maxIn,
    ...s.maxFee,
    ...s.routes,
    BigInt(s.expiryEpoch),
    BigInt(s.ticketsPerEpoch),
  ]);
}

export const policyHash = (ownerNpk: bigint, params: bigint): bigint =>
  poseidon2Hash([DOMAIN.POLICY, ownerNpk, params]);

export const epochTicket = (nk: bigint, epoch: number, k: bigint): bigint =>
  poseidon2Hash([DOMAIN.TICKET, nk, BigInt(epoch), k]);

export const epochOf = (unixSeconds: bigint): number => Number(unixSeconds / EPOCH_SECONDS);

/** keccak256(route bytes) mod p: the swap circuit's `route` input and the Pool's allowlist key. */
export const routeField = (route: Uint8Array): bigint =>
  BigInt(`0x${Array.from(keccak_256(route), (b) => b.toString(16).padStart(2, "0")).join("")}`) % FIELD_MODULUS;
