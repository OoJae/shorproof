/**
 * Post-quantum note encryption for notes sent to OTHER people.
 *
 *   KEM  : X-Wing (ML-KEM-768 + X25519, draft-connolly-cfrg-xwing-kem) via @noble/post-quantum
 *          `ml_kem768_x25519`. Hybrid: breaking it needs BOTH lattice and curve broken, so a
 *          quantum attacker who harvests ciphertexts today still can't open them later.
 *   KDF  : SHAKE256(DOMAIN || ss) -> 32-byte key || 12-byte nonce. Key is single-use (fresh
 *          encapsulation per note), so a derived nonce is safe.
 *   AEAD : ChaCha20-Poly1305, AAD = the note commitment `cm` (binds ciphertext to its note,
 *          preventing transplanting a ciphertext onto another commitment).
 *
 * Notes to SELF are not encrypted here — they use the in-circuit Poseidon2 sponge cipher
 * (guaranteed delivery, no KEM bytes). See docs/ARCHITECTURE.md.
 *
 * ChaCha20-Poly1305 is not key-committing. Callers MUST check the decrypted opening against
 * the on-chain commitment (notes.ts does) — that defeats multi-key ("invisible salamander")
 * ciphertexts. No classical "view tags" are emitted: a curve-derived tag would let a future
 * quantum attacker link notes.
 *
 * Security status: @noble/post-quantum is self-audited only and has no side-channel
 * protection. Cross-checked against RustCrypto's `x-wing` crate in rust/pq-vectors.
 */
import { ml_kem768_x25519 as XWing } from "@noble/post-quantum/hybrid.js";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { shake256 } from "@noble/hashes/sha3.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";

const DOMAIN = utf8ToBytes("shorproof/note-kem/v1");
export const XWING_SEED_BYTES = 32;
export const XWING_PUBLIC_KEY_BYTES = 1216; // 1184 (ML-KEM-768) + 32 (X25519)
export const XWING_CIPHERTEXT_BYTES = 1120; // 1088 (ML-KEM-768) + 32 (X25519)
export const AEAD_TAG_BYTES = 16;

export interface KemKeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

/** Deterministic keypair from a 32-byte seed (derived from the wallet seed → recoverable). */
export function kemKeyPairFromSeed(seed: Uint8Array): KemKeyPair {
  if (seed.length !== XWING_SEED_BYTES) throw new Error(`X-Wing seed must be ${XWING_SEED_BYTES} bytes`);
  return XWing.keygen(seed);
}

function kdf(sharedSecret: Uint8Array): { key: Uint8Array; nonce: Uint8Array } {
  const okm = shake256(concatBytes(DOMAIN, sharedSecret), { dkLen: 44 });
  return { key: okm.subarray(0, 32), nonce: okm.subarray(32, 44) };
}

/**
 * Seal a note opening to a recipient. Output: xwingCiphertext(1120) || aeadCiphertext(len+16).
 * `cm` is the 32-byte note commitment, used as AAD.
 */
export function sealNote(recipientPublicKey: Uint8Array, plaintext: Uint8Array, cm: Uint8Array): Uint8Array {
  const { cipherText, sharedSecret } = XWing.encapsulate(recipientPublicKey);
  const { key, nonce } = kdf(sharedSecret);
  const body = chacha20poly1305(key, nonce, cm).encrypt(plaintext);
  return concatBytes(cipherText, body);
}

/**
 * Trial-decrypt. Returns null if this note isn't for us or was tampered with.
 * (ML-KEM's implicit rejection yields a random secret on foreign ciphertexts → AEAD fails.)
 */
export function openNote(secretKey: Uint8Array, sealed: Uint8Array, cm: Uint8Array): Uint8Array | null {
  if (sealed.length < XWING_CIPHERTEXT_BYTES + AEAD_TAG_BYTES) return null;
  const kemCt = sealed.subarray(0, XWING_CIPHERTEXT_BYTES);
  const body = sealed.subarray(XWING_CIPHERTEXT_BYTES);
  try {
    const { key, nonce } = kdf(XWing.decapsulate(kemCt, secretKey));
    return chacha20poly1305(key, nonce, cm).decrypt(body);
  } catch {
    return null;
  }
}

/** Bytes a sealed note occupies on-chain for a plaintext of `n` bytes. */
export const sealedSize = (n: number) => XWING_CIPHERTEXT_BYTES + n + AEAD_TAG_BYTES;
