/**
 * The on-device vault: the account's 32-byte entropy, encrypted with a password so a stolen
 * browser profile or a leaked backup file doesn't give away the keys.
 *
 *   key = scrypt(password, salt, N, r, p) → 32 bytes
 *   ct  = XChaCha20-Poly1305(key, random 24-byte nonce, AAD = "shorproof/vault/v1")
 *
 * Symmetric crypto only, so nothing here weakens against a quantum computer beyond Grover's
 * square-root speed-up, which a 256-bit key absorbs. The password protects this copy only:
 * the recovery phrase is the real backup.
 */
import { scryptAsync } from "@noble/hashes/scrypt.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { ENTROPY_BYTES } from "./account";
import { bytesToHex, hexToBytes, type Hex } from "./joinsplit";

export interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

/** 64 MiB of memory: slow enough to resist guessing, light enough for phones. */
export const DEFAULT_SCRYPT: ScryptParams = { N: 2 ** 16, r: 8, p: 1 };
export const MIN_PASSWORD_LENGTH = 10;

export interface Vault {
  v: 1;
  kdf: { name: "scrypt"; salt: Hex } & ScryptParams;
  nonce: Hex;
  ct: Hex;
}

const AAD = utf8ToBytes("shorproof/vault/v1");

export class WrongPasswordError extends Error {
  constructor() {
    super("wrong password");
  }
}

async function kdf(password: string, salt: Uint8Array, prm: ScryptParams): Promise<Uint8Array> {
  return scryptAsync(utf8ToBytes(password.normalize("NFKC")), salt, { ...prm, dkLen: 32, maxmem: 2 ** 28 });
}

export async function sealVault(entropy: Uint8Array, password: string, prm: ScryptParams = DEFAULT_SCRYPT): Promise<Vault> {
  if (entropy.length !== ENTROPY_BYTES) throw new Error(`entropy must be ${ENTROPY_BYTES} bytes`);
  if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`use at least ${MIN_PASSWORD_LENGTH} characters`);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const nonce = crypto.getRandomValues(new Uint8Array(24));
  const key = await kdf(password, salt, prm);
  const ct = xchacha20poly1305(key, nonce, AAD).encrypt(entropy);
  key.fill(0);
  return { v: 1, kdf: { name: "scrypt", salt: bytesToHex(salt), ...prm }, nonce: bytesToHex(nonce), ct: bytesToHex(ct) };
}

export async function openVault(vault: Vault, password: string): Promise<Uint8Array> {
  if (vault.v !== 1 || vault.kdf.name !== "scrypt") throw new Error("unsupported vault format");
  const { N, r, p } = vault.kdf;
  // Refuse parameters a tampered vault could use to freeze the tab or weaken the key.
  if (N < 2 ** 14 || N > 2 ** 20 || r !== 8 || p < 1 || p > 4) throw new Error("vault has unsafe scrypt parameters");
  const key = await kdf(password, hexToBytes(vault.kdf.salt), { N, r, p });
  try {
    const entropy = xchacha20poly1305(key, hexToBytes(vault.nonce), AAD).decrypt(hexToBytes(vault.ct));
    if (entropy.length !== ENTROPY_BYTES) throw new Error("corrupt vault");
    return entropy;
  } catch (e) {
    if (e instanceof Error && e.message === "corrupt vault") throw e;
    throw new WrongPasswordError();
  } finally {
    key.fill(0);
  }
}

export function isVault(x: unknown): x is Vault {
  const v = x as Vault;
  return (
    !!v &&
    v.v === 1 &&
    v.kdf?.name === "scrypt" &&
    typeof v.kdf.salt === "string" &&
    typeof v.nonce === "string" &&
    typeof v.ct === "string"
  );
}
