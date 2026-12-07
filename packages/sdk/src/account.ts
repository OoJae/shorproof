/**
 * A Shorproof account: one random recovery phrase → every private key.
 *
 *   entropy  = 256 random bits, shown to the user as a 24-word BIP-39 phrase
 *   chain    = the chain id as 8 bytes, big-endian (46630 testnet, 4663 mainnet)
 *   pool     = the pool contract address, 20 bytes
 *
 * Keys are per (chain, pool):
 *   sk       = SHAKE256("shorproof/v2/spend-key"  || chain || pool || entropy, 64 bytes) mod p
 *   kemSeed  = SHAKE256("shorproof/v2/xwing-seed" || chain || pool || entropy, 32 bytes)
 * Agent i (a policy sub-account, docs/SWAP.md) under the same scope:
 *   sk_A     = SHAKE256("shorproof/v2/agent-spend-key"  || chain || pool || i (4 bytes) || entropy, 64 bytes) mod p
 *   kemSeed_A= SHAKE256("shorproof/v2/agent-xwing-seed" || chain || pool || i (4 bytes) || entropy, 32 bytes)
 *   auth, nk, npk from sk (notes.ts) · X-Wing keypair from kemSeed (crypto/kem.ts)
 *
 * A hatch claim (contracts/src/emergency/Hatch.sol) publishes sk. Binding the chain id and the
 * pool address means a claim in one pool exposes nothing that spends or links notes in any other
 * pool or on the other network, and addresses in different pools can't be linked to each other.
 *
 * Pool v1 (testnet only) predates this and uses the legacy per-chain derivation:
 *   sk       = SHAKE256("shorproof/v1/spend-key"  || chain || entropy, 64 bytes) mod p
 *   kemSeed  = SHAKE256("shorproof/v1/xwing-seed" || chain || entropy, 32 bytes)
 * Only the scope `LEGACY_POOL_V1` (testnet, that pool's address) selects it, so pointing a
 * wallet at a new pool changes its keys with it. Every other scope, and all of mainnet, is per pool.
 *
 * The phrase is used as raw entropy, NOT through BIP-39's PBKDF2 seed and NOT through BIP-32,
 * and every output is domain-tagged. So the same 24 words imported into an Ethereum wallet give
 * unrelated keys, and vice versa.
 *
 * Keys are never derived from a wallet signature. An ECDSA signature can be reproduced by anyone
 * who recovers the wallet's secp256k1 key, which a quantum computer can do from any exposed
 * public key. A signature-derived seed would let that attacker open every past note.
 * Many wallets also don't sign deterministically, which would make recovery impossible.
 */
import { bech32m } from "@scure/base";
import { entropyToMnemonic, generateMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { shake256 } from "@noble/hashes/sha3.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { type KemKeyPair, kemKeyPairFromSeed, XWING_PUBLIC_KEY_BYTES } from "./crypto/kem";
import { FIELD_MODULUS } from "./crypto/poseidon2";
import { bytesToHex, hexToBytes } from "./joinsplit";
import { deriveKeys, type SpendingKeys } from "./notes";

export const ENTROPY_BYTES = 32;
export const PHRASE_WORDS = 24;

/** Which Robinhood Chain network an account or address belongs to. */
export type AddressNetwork = "testnet" | "mainnet";
export const NETWORK_CHAIN_ID: Record<AddressNetwork, number> = { testnet: 46630, mainnet: 4663 };

const TAG_SPEND_V1 = utf8ToBytes("shorproof/v1/spend-key");
const TAG_KEM_V1 = utf8ToBytes("shorproof/v1/xwing-seed");
const TAG_SPEND = utf8ToBytes("shorproof/v2/spend-key");
const TAG_KEM = utf8ToBytes("shorproof/v2/xwing-seed");
const TAG_AGENT_SPEND = utf8ToBytes("shorproof/v2/agent-spend-key");
const TAG_AGENT_KEM = utf8ToBytes("shorproof/v2/agent-xwing-seed");

/**
 * Where a set of keys is valid: one pool on one network. Every scope names its pool, so a
 * wallet's keys follow the pool it points at: switching pools can't silently reuse another
 * pool's keys.
 */
export interface KeyScope {
  network: AddressNetwork;
  pool: `0x${string}`;
}
/** @deprecated Same as KeyScope; kept so existing imports compile. */
export type AccountScope = KeyScope;

/**
 * Pool v1 on testnet, which predates per-pool keys. Its scope (and only its scope) derives the
 * legacy v1 keys (chain-wide, `shorproof/v1/…` tags) and uses version-1 addresses.
 */
export const LEGACY_POOL_V1: KeyScope = { network: "testnet", pool: "0x1c100B54143dAEEEc01D9EEe193f52883B09a2ad" };

/** The highest agent index (agent indices are 4 bytes). */
export const MAX_AGENT_INDEX = 0xffffffff;

export interface Account {
  spend: SpendingKeys;
  kem: KemKeyPair;
  /** The pool these keys belong to. `addressOf` carries it, so an address can't name another pool. */
  scope: KeyScope;
}

/** A fresh 24-word recovery phrase (256 bits from the platform CSPRNG). */
export const generateRecoveryPhrase = (): string => generateMnemonic(wordlist, 256);

/** Lower-case, single-spaced, so pasted phrases with odd whitespace or capitals still work. */
export const normalizePhrase = (phrase: string): string => phrase.trim().toLowerCase().split(/\s+/).join(" ");

/** True for a well-formed 24-word phrase with a valid checksum. */
export function isValidRecoveryPhrase(phrase: string): boolean {
  const p = normalizePhrase(phrase);
  return p.split(" ").length === PHRASE_WORDS && validateMnemonic(p, wordlist);
}

export function phraseToEntropy(phrase: string): Uint8Array {
  const p = normalizePhrase(phrase);
  if (p.split(" ").length !== PHRASE_WORDS) throw new Error(`a recovery phrase has ${PHRASE_WORDS} words`);
  if (!validateMnemonic(p, wordlist)) throw new Error("not a valid recovery phrase (a word is wrong or misspelled)");
  return mnemonicToEntropy(p, wordlist);
}

export const entropyToPhrase = (entropy: Uint8Array): string => {
  if (entropy.length !== ENTROPY_BYTES) throw new Error(`entropy must be ${ENTROPY_BYTES} bytes`);
  return entropyToMnemonic(entropy, wordlist);
};

function chainIdBytes(network: AddressNetwork): Uint8Array {
  const id = NETWORK_CHAIN_ID[network];
  if (id === undefined) throw new Error(`unknown network ${String(network)}`);
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(id));
  return out;
}

/** The pool address as 20 bytes. Case-insensitive; the zero address is refused. */
function poolBytes(pool: string): Uint8Array {
  if (typeof pool !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(pool)) throw new Error("pool must be a 20-byte hex address");
  const b = hexToBytes(pool.toLowerCase());
  if (b.every((x) => x === 0)) throw new Error("pool must not be the zero address");
  return b;
}

/** Validates a scope (a known network, a nonzero 20-byte pool) and returns it normalised. */
function checkScope(scope: KeyScope): KeyScope {
  if (typeof scope !== "object" || scope === null) throw new Error("a key scope is { network, pool }: keys are per pool");
  chainIdBytes(scope.network);
  return { network: scope.network, pool: bytesToHex(poolBytes(scope.pool)) as `0x${string}` };
}

/** True only for testnet Pool v1 (case-insensitive). */
export const isLegacyScope = (scope: KeyScope): boolean =>
  scope.network === LEGACY_POOL_V1.network && scope.pool.toLowerCase() === LEGACY_POOL_V1.pool.toLowerCase();

/** chain || pool, or chain alone for the legacy Pool v1 scope. */
function scopeBytes(scope: KeyScope): Uint8Array {
  checkScope(scope);
  if (isLegacyScope(scope)) return chainIdBytes(scope.network);
  return concatBytes(chainIdBytes(scope.network), poolBytes(scope.pool));
}

const sameScope = (a: KeyScope, b: KeyScope): boolean =>
  a.network === b.network && a.pool.toLowerCase() === b.pool.toLowerCase();

/**
 * The two secrets an account is built from. An agent gets exactly these for its own index (never
 * the phrase): enough to spend and find its policy notes, nothing else.
 */
export interface KeyMaterial {
  sk: bigint;
  kemSeed: Uint8Array;
}

function deriveMaterial(spendTag: Uint8Array, kemTag: Uint8Array, prefix: Uint8Array, entropy: Uint8Array): KeyMaterial {
  if (entropy.length !== ENTROPY_BYTES) throw new Error(`entropy must be ${ENTROPY_BYTES} bytes`);
  // 512 bits reduced mod p: the bias is below 2^-250.
  const sk = BigInt(bytesToHex(shake256(concatBytes(spendTag, prefix, entropy), { dkLen: 64 }))) % FIELD_MODULUS;
  if (sk === 0n) throw new Error("degenerate spend key"); // probability ~2^-254
  return { sk, kemSeed: shake256(concatBytes(kemTag, prefix, entropy), { dkLen: 32 }) };
}

/** Rebuild an account from its key material (e.g. an agent's credential). */
export function accountFromKeyMaterial(m: KeyMaterial, scope: KeyScope): Account {
  if (typeof m.sk !== "bigint" || m.sk <= 0n || m.sk >= FIELD_MODULUS) throw new Error("spend key out of field");
  return { spend: deriveKeys(m.sk), kem: kemKeyPairFromSeed(m.kemSeed), scope: checkScope(scope) };
}

const deriveAccount = (spendTag: Uint8Array, kemTag: Uint8Array, prefix: Uint8Array, entropy: Uint8Array, scope: KeyScope): Account =>
  accountFromKeyMaterial(deriveMaterial(spendTag, kemTag, prefix, entropy), scope);

/**
 * The account for one pool on one network. The same entropy gives unrelated keys in every
 * scope; `LEGACY_POOL_V1` gives the legacy v1 keys.
 */
export function accountFromEntropy(entropy: Uint8Array, scope: KeyScope): Account {
  const prefix = scopeBytes(scope);
  return isLegacyScope(scope)
    ? deriveAccount(TAG_SPEND_V1, TAG_KEM_V1, prefix, entropy, scope)
    : deriveAccount(TAG_SPEND, TAG_KEM, prefix, entropy, scope);
}

/**
 * Agent `index`'s keys under `scope`: the key a policy sub-account's notes belong to. The owner
 * derives them from the phrase (to fund, watch and revoke the agent) and hands only these to the
 * agent. Unrelated to the owner's own keys and to every other agent index.
 */
export const agentAccountFromEntropy = (entropy: Uint8Array, scope: KeyScope, index: number): Account =>
  accountFromKeyMaterial(agentKeyMaterial(entropy, scope, index), scope);

/** Agent `index`'s key material: what the owner hands to the agent (see agent.ts). */
export function agentKeyMaterial(entropy: Uint8Array, scope: KeyScope, index: number): KeyMaterial {
  checkScope(scope);
  if (isLegacyScope(scope)) throw new Error("Pool v1 has no agent accounts");
  if (!Number.isInteger(index) || index < 0 || index > MAX_AGENT_INDEX) throw new Error("agent index must be a u32");
  const i = new Uint8Array(4);
  new DataView(i.buffer).setUint32(0, index);
  return deriveMaterial(TAG_AGENT_SPEND, TAG_AGENT_KEM, concatBytes(scopeBytes(scope), i), entropy);
}

export const accountFromPhrase = (phrase: string, scope: KeyScope): Account =>
  accountFromEntropy(phraseToEntropy(phrase), scope);

export const agentAccountFromPhrase = (phrase: string, scope: KeyScope, index: number): Account =>
  agentAccountFromEntropy(phraseToEntropy(phrase), scope, index);

// ------------------------------------------------------------------ addresses

/**
 * What a sender needs to pay you privately: `npk` goes into the note commitment, and the X-Wing
 * public key seals the note's opening so only you can find it. `pool` is the pool the keys belong
 * to: set by `addressOf` and `decodeAddress` (for a v1 address, the Pool v1 it was decoded for).
 */
export interface ShorproofAddress {
  npk: bigint;
  kemPublicKey: Uint8Array;
  pool?: `0x${string}`;
  network?: AddressNetwork;
}

const HRP: Record<AddressNetwork, string> = { testnet: "tshor", mainnet: "shor" };
/** v1: no pool (legacy Pool v1, testnet). v2: carries the pool address. */
const ADDRESS_V1 = 1;
const ADDRESS_V2 = 2;
const ADDRESS_V1_BYTES = 1 + 32 + XWING_PUBLIC_KEY_BYTES;
const ADDRESS_V2_BYTES = 1 + 20 + 32 + XWING_PUBLIC_KEY_BYTES;

export const addressOf = (a: Account): ShorproofAddress => ({
  npk: a.spend.npk,
  kemPublicKey: a.kem.publicKey,
  pool: a.scope.pool,
  network: a.scope.network,
});

/**
 * bech32m with a network prefix (`tshor1…` on testnet, `shor1…` on mainnet), so a testnet
 * address can't be pasted into a mainnet send. A pool scope gives a v2 address that names its
 * pool, so a wallet refuses to pay it into a different pool (where the recipient's keys differ
 * and the note would never be found). It is long (about 2,000 characters) because it carries a
 * post-quantum public key; short handles come later through an on-chain registry.
 */
export function encodeAddress(a: ShorproofAddress, scope: KeyScope): string {
  if (a.kemPublicKey.length !== XWING_PUBLIC_KEY_BYTES) throw new Error("bad X-Wing public key length");
  if (a.npk <= 0n || a.npk >= FIELD_MODULUS) throw new Error("npk out of field");
  scopeBytes(scope); // validates the scope
  if ((a.pool !== undefined && a.pool.toLowerCase() !== scope.pool.toLowerCase()) || (a.network !== undefined && a.network !== scope.network)) {
    throw new Error("these keys belong to a different pool; derive the account for this pool");
  }
  const npk = hexToBytes(a.npk.toString(16).padStart(64, "0"));
  const payload = isLegacyScope(scope)
    ? concatBytes(Uint8Array.of(ADDRESS_V1), npk, a.kemPublicKey)
    : concatBytes(Uint8Array.of(ADDRESS_V2), poolBytes(scope.pool), npk, a.kemPublicKey);
  return bech32m.encode(HRP[scope.network], bech32m.toWords(payload), false);
}

/** An account's own address, in its own pool. */
export const encodeAccountAddress = (a: Account): string => encodeAddress(addressOf(a), a.scope);

/**
 * Decodes an address for paying into `scope`. Refuses an address of the other network, of a
 * different pool, or of the other address version (a legacy address can't receive in a v2 pool,
 * and the other way round, because the keys differ).
 */
export function decodeAddress(s: string, scope: KeyScope): ShorproofAddress {
  scopeBytes(scope); // validates the scope
  const legacy = isLegacyScope(scope);
  const network = scope.network;
  const str = s.trim().toLowerCase().replace(/\s+/g, "");
  let decoded;
  try {
    decoded = bech32m.decode(str as `${string}1${string}`, false);
  } catch {
    throw new Error("not a Shorproof address (checksum failed; check it was copied in full)");
  }
  if (decoded.prefix !== HRP[network]) {
    const other = decoded.prefix === HRP.mainnet || decoded.prefix === HRP.testnet;
    throw new Error(other ? `that is a ${network === "testnet" ? "mainnet" : "testnet"} address` : "not a Shorproof address");
  }
  const payload = bech32m.fromWords(decoded.words);
  const version = payload[0];
  let pool: `0x${string}` | undefined;
  let rest: Uint8Array;
  if (version === ADDRESS_V1 && payload.length === ADDRESS_V1_BYTES) {
    if (!legacy) throw new Error("that address is for Pool v1; ask the recipient for an address in this pool");
    pool = LEGACY_POOL_V1.pool;
    rest = payload.subarray(1);
  } else if (version === ADDRESS_V2 && payload.length === ADDRESS_V2_BYTES) {
    pool = bytesToHex(payload.subarray(1, 21)) as `0x${string}`;
    if (legacy) throw new Error("that address is for a newer pool, not Pool v1");
    if (pool !== bytesToHex(poolBytes(scope.pool))) throw new Error("that address is for a different pool");
    rest = payload.subarray(21);
  } else {
    throw new Error("unsupported address version");
  }
  const npk = BigInt(bytesToHex(rest.subarray(0, 32)));
  if (npk === 0n || npk >= FIELD_MODULUS) throw new Error("address has an invalid note key");
  return { npk, kemPublicKey: rest.slice(32), pool, network };
}

/** Short, human-checkable form for display: prefix, first and last characters. */
export const shortAddress = (encoded: string): string => `${encoded.slice(0, 14)}…${encoded.slice(-8)}`;
