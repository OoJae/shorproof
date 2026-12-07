/**
 * Agent credentials: what an owner hands to an AI agent so it can trade a policy sub-account
 * (docs/SWAP.md, "Agents").
 *
 * The credential holds the agent's own key material for one index (never the owner's phrase),
 * the owner's npk and the full policy. With it the agent can find and swap its policy notes,
 * within the policy, and nothing else: the circuits refuse every unshield, transfer, or swap
 * outside the allowed assets, routes, caps, fee caps, expiry and daily tickets. The owner revokes
 * by moving the notes out with its own key.
 *
 * It is a secret (it spends the policy notes) and private (the policy links the agent's trades),
 * so it belongs in an OS keychain, not in a config file or a chat.
 */
import {
  type AddressNetwork,
  type Account,
  type KeyScope,
  NETWORK_CHAIN_ID,
  accountFromEntropy,
  accountFromKeyMaterial,
  agentKeyMaterial,
  MAX_AGENT_INDEX,
} from "./account";
import { FIELD_MODULUS } from "./crypto/poseidon2";
import { XWING_SEED_BYTES } from "./crypto/kem";
import { bytesToHex, hexToBytes, type Hex } from "./joinsplit";
import { assetField, MAX_VALUE } from "./notes";
import { type AgentPolicy, paramsHash, policyHash, policySlots, POLICY_SLOTS, routeField } from "./policy";

/** Swaps per UTC day a credential may allow. The circuit takes more; past this, a policy is a mistake. */
export const MAX_TICKETS_PER_EPOCH = 1024;

/** A policy as the owner writes it: token addresses and route bytes (the circuit stores hashes). */
export interface AgentPolicySpec {
  assets: { token: Hex; maxIn: bigint; maxFee: bigint }[];
  /** Adapter route bytes (for the v4 adapter: abi-encoded PoolKey). */
  routes: Hex[];
  expiryEpoch: number;
  ticketsPerEpoch: number;
}

export interface AgentCredential {
  network: AddressNetwork;
  pool: Hex;
  index: number;
  sk: bigint;
  kemSeed: Uint8Array;
  ownerNpk: bigint;
  policy: AgentPolicySpec;
}

export const AGENT_CREDENTIAL_TYPE = "shorproof-agent-key";
export const AGENT_CREDENTIAL_VERSION = 1;
const MAX_ROUTE_BYTES = 1024;

/** The circuit form of a policy spec. */
export function agentPolicy(spec: AgentPolicySpec): AgentPolicy {
  const p: AgentPolicy = {
    assets: spec.assets.map((a) => ({ asset: assetField(a.token), maxIn: a.maxIn, maxFee: a.maxFee })),
    routes: spec.routes.map((r) => routeField(hexToBytes(r))),
    expiryEpoch: spec.expiryEpoch,
    ticketsPerEpoch: spec.ticketsPerEpoch,
  };
  policySlots(p); // validates sizes and ranges
  return p;
}

/** The owner side: agent `index`'s credential for `scope`, from the owner's phrase entropy. */
export function issueAgentCredential(entropy: Uint8Array, scope: KeyScope, index: number, policy: AgentPolicySpec): AgentCredential {
  agentPolicy(policy);
  const m = agentKeyMaterial(entropy, scope, index);
  return {
    network: scope.network,
    pool: scope.pool.toLowerCase() as Hex,
    index,
    sk: m.sk,
    kemSeed: m.kemSeed,
    ownerNpk: accountFromEntropy(entropy, scope).spend.npk,
    policy,
  };
}

export const agentScope = (c: AgentCredential): KeyScope => ({ network: c.network, pool: c.pool });
export const agentAccountFromCredential = (c: AgentCredential): Account =>
  accountFromKeyMaterial({ sk: c.sk, kemSeed: c.kemSeed }, agentScope(c));
/** The policy hash every note of this agent carries. */
export const agentPolicyHash = (c: AgentCredential): bigint => policyHash(c.ownerNpk, paramsHash(agentPolicy(c.policy)));

const hex32 = (x: bigint) => `0x${x.toString(16).padStart(64, "0")}` as Hex;

export function encodeAgentCredential(c: AgentCredential): string {
  validate(c);
  return JSON.stringify({
    type: AGENT_CREDENTIAL_TYPE,
    version: AGENT_CREDENTIAL_VERSION,
    network: c.network,
    pool: c.pool.toLowerCase(),
    index: c.index,
    sk: hex32(c.sk),
    kemSeed: bytesToHex(c.kemSeed),
    ownerNpk: hex32(c.ownerNpk),
    policy: {
      assets: c.policy.assets.map((a) => ({ token: a.token.toLowerCase(), maxIn: a.maxIn.toString(), maxFee: a.maxFee.toString() })),
      routes: c.policy.routes.map((r) => r.toLowerCase()),
      expiryEpoch: c.policy.expiryEpoch,
      ticketsPerEpoch: c.policy.ticketsPerEpoch,
    },
  });
}

/** Strict parse: exact keys and types, every value range-checked. Throws a short reason. */
export function decodeAgentCredential(text: string): AgentCredential {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error("agent credential is not JSON");
  }
  const o = obj(j, "credential", ["type", "version", "network", "pool", "index", "sk", "kemSeed", "ownerNpk", "policy"]);
  if (o.type !== AGENT_CREDENTIAL_TYPE) throw new Error("not a Shorproof agent credential");
  if (o.version !== AGENT_CREDENTIAL_VERSION) throw new Error(`unsupported agent credential version ${String(o.version)}`);
  if (typeof o.network !== "string" || !(o.network in NETWORK_CHAIN_ID)) throw new Error("credential: bad network");
  const pol = obj(o.policy, "policy", ["assets", "routes", "expiryEpoch", "ticketsPerEpoch"]);
  if (!Array.isArray(pol.assets) || pol.assets.length > POLICY_SLOTS) throw new Error("policy: bad assets");
  if (!Array.isArray(pol.routes) || pol.routes.length > POLICY_SLOTS) throw new Error("policy: bad routes");
  const c: AgentCredential = {
    network: o.network as AddressNetwork,
    pool: address(o.pool, "pool"),
    index: int(o.index, "index", MAX_AGENT_INDEX),
    sk: field(o.sk, "sk"),
    kemSeed: bytes(o.kemSeed, "kemSeed", XWING_SEED_BYTES),
    ownerNpk: field(o.ownerNpk, "ownerNpk"),
    policy: {
      assets: pol.assets.map((a: unknown, i: number) => {
        const x = obj(a, `policy.assets[${i}]`, ["token", "maxIn", "maxFee"]);
        return { token: address(x.token, "token"), maxIn: u128(x.maxIn, "maxIn"), maxFee: u128(x.maxFee, "maxFee") };
      }),
      routes: pol.routes.map((r: unknown) => {
        if (typeof r !== "string" || !/^0x([0-9a-f]{2})+$/i.test(r) || (r.length - 2) / 2 > MAX_ROUTE_BYTES) throw new Error("policy: bad route");
        return r.toLowerCase() as Hex;
      }),
      expiryEpoch: int(pol.expiryEpoch, "expiryEpoch", 2 ** 32 - 1),
      ticketsPerEpoch: int(pol.ticketsPerEpoch, "ticketsPerEpoch", MAX_TICKETS_PER_EPOCH),
    },
  };
  validate(c);
  return c;
}

function validate(c: AgentCredential): void {
  agentPolicy(c.policy);
  if (c.sk <= 0n || c.sk >= FIELD_MODULUS) throw new Error("credential: sk out of field");
  if (c.ownerNpk <= 0n || c.ownerNpk >= FIELD_MODULUS) throw new Error("credential: ownerNpk out of field");
  if (c.kemSeed.length !== XWING_SEED_BYTES) throw new Error("credential: bad kemSeed");
  if (c.policy.ticketsPerEpoch < 1) throw new Error("policy: needs at least one ticket a day");
  agentAccountFromCredential(c); // validates the scope
}

function obj(v: unknown, what: string, keys: string[]): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${what}: not an object`);
  const o = v as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  const missing = keys.filter((k) => !(k in o));
  if (extra.length || missing.length) throw new Error(`${what}: unexpected or missing fields`);
  return o;
}
function int(v: unknown, what: string, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > max) throw new Error(`credential: bad ${what}`);
  return v;
}
function address(v: unknown, what: string): Hex {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`credential: bad ${what}`);
  return v.toLowerCase() as Hex;
}
function field(v: unknown, what: string): bigint {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new Error(`credential: bad ${what}`);
  const x = BigInt(v);
  if (x <= 0n || x >= FIELD_MODULUS) throw new Error(`credential: ${what} out of field`);
  return x;
}
function u128(v: unknown, what: string): bigint {
  if (typeof v !== "string" || !/^\d{1,39}$/.test(v)) throw new Error(`policy: bad ${what}`);
  const x = BigInt(v);
  if (x > MAX_VALUE) throw new Error(`policy: ${what} out of u128`);
  return x;
}
function bytes(v: unknown, what: string, n: number): Uint8Array {
  if (typeof v !== "string" || v.length !== 2 + 2 * n || !/^0x[0-9a-fA-F]+$/.test(v)) throw new Error(`credential: bad ${what}`);
  return hexToBytes(v);
}
