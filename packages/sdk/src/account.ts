/**
 * A Shorproof account: one random recovery phrase → every private key.
 *
 *   entropy  = 256 random bits, shown to the user as a 24-word BIP-39 phrase
 *   chain    = the chain id as 8 bytes, big-endian (46630 testnet, 4663 mainnet)
 *   sk       = SHAKE256("shorproof/v1/spend-key" || chain || entropy, 64 bytes) mod p
 *   kemSeed  = SHAKE256("shorproof/v1/xwing-seed" || chain || entropy, 32 bytes)
 *   auth, nk, npk from sk (notes.ts) · X-Wing keypair from kemSeed (crypto/kem.ts)
 *
 * The chain id keeps one phrase's testnet and mainnet keys unrelated. A hatch claim
 * (contracts/src/emergency/Hatch.sol) publishes sk, so a claim on one chain must not expose
 * the keys of another. It also stops a testnet address from being linkable to the mainnet one.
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

const TAG_SPEND = utf8ToBytes("shorproof/v1/spend-key");
const TAG_KEM = utf8ToBytes("shorproof/v1/xwing-seed");

export interface Account {
  spend: SpendingKeys;
  kem: KemKeyPair;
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

/** The account for `network`. The same entropy gives unrelated keys on each network. */
export function accountFromEntropy(entropy: Uint8Array, network: AddressNetwork): Account {
  if (entropy.length !== ENTROPY_BYTES) throw new Error(`entropy must be ${ENTROPY_BYTES} bytes`);
  const chain = chainIdBytes(network);
  // 512 bits reduced mod p: the bias is below 2^-250.
  const sk = BigInt(bytesToHex(shake256(concatBytes(TAG_SPEND, chain, entropy), { dkLen: 64 }))) % FIELD_MODULUS;
  if (sk === 0n) throw new Error("degenerate spend key"); // probability ~2^-254
  return {
    spend: deriveKeys(sk),
    kem: kemKeyPairFromSeed(shake256(concatBytes(TAG_KEM, chain, entropy), { dkLen: 32 })),
  };
}

export const accountFromPhrase = (phrase: string, network: AddressNetwork): Account =>
  accountFromEntropy(phraseToEntropy(phrase), network);

// ------------------------------------------------------------------ addresses

/**
 * What a sender needs to pay you privately: `npk` goes into the note commitment, and the X-Wing
 * public key seals the note's opening so only you can find it.
 */
export interface ShorproofAddress {
  npk: bigint;
  kemPublicKey: Uint8Array;
}

const HRP: Record<AddressNetwork, string> = { testnet: "tshor", mainnet: "shor" };
const ADDRESS_VERSION = 1;
const ADDRESS_PAYLOAD_BYTES = 1 + 32 + XWING_PUBLIC_KEY_BYTES;

export const addressOf = (a: Account): ShorproofAddress => ({ npk: a.spend.npk, kemPublicKey: a.kem.publicKey });

/**
 * bech32m with a network prefix (`tshor1…` on testnet, `shor1…` on mainnet), so a testnet
 * address can't be pasted into a mainnet send. It is long (about 2,000 characters) because it
 * carries a post-quantum public key; short handles come later through an on-chain registry.
 */
export function encodeAddress(a: ShorproofAddress, network: AddressNetwork): string {
  if (a.kemPublicKey.length !== XWING_PUBLIC_KEY_BYTES) throw new Error("bad X-Wing public key length");
  if (a.npk <= 0n || a.npk >= FIELD_MODULUS) throw new Error("npk out of field");
  const payload = concatBytes(
    Uint8Array.of(ADDRESS_VERSION),
    hexToBytes(a.npk.toString(16).padStart(64, "0")),
    a.kemPublicKey,
  );
  return bech32m.encode(HRP[network], bech32m.toWords(payload), false);
}

export function decodeAddress(s: string, network: AddressNetwork): ShorproofAddress {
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
  if (payload.length !== ADDRESS_PAYLOAD_BYTES || payload[0] !== ADDRESS_VERSION) throw new Error("unsupported address version");
  const npk = BigInt(bytesToHex(payload.subarray(1, 33)));
  if (npk === 0n || npk >= FIELD_MODULUS) throw new Error("address has an invalid note key");
  return { npk, kemPublicKey: payload.slice(33) };
}

/** Short, human-checkable form for display: prefix, first and last characters. */
export const shortAddress = (encoded: string): string => `${encoded.slice(0, 14)}…${encoded.slice(-8)}`;
