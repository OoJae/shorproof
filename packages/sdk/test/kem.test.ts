import { describe, expect, it } from "vitest";
import { randomBytes } from "@noble/hashes/utils.js";
import {
  XWING_CIPHERTEXT_BYTES,
  XWING_PUBLIC_KEY_BYTES,
  kemKeyPairFromSeed,
  openNote,
  sealNote,
  sealedSize,
} from "../src/crypto/kem";

const seed = new Uint8Array(32).fill(7);
const cm = new Uint8Array(32).fill(0xc0);
const opening = randomBytes(128);

describe("X-Wing note encryption", () => {
  it("derives keys deterministically from a seed (wallet recovery)", () => {
    const a = kemKeyPairFromSeed(seed);
    const b = kemKeyPairFromSeed(seed);
    expect(a.publicKey).toEqual(b.publicKey);
    expect(a.publicKey.length).toBe(XWING_PUBLIC_KEY_BYTES);
  });

  it("round-trips a note opening", () => {
    const kp = kemKeyPairFromSeed(seed);
    const sealed = sealNote(kp.publicKey, opening, cm);
    expect(sealed.length).toBe(sealedSize(128));
    expect(openNote(kp.secretKey, sealed, cm)).toEqual(opening);
  });

  it("encapsulation is randomized (same note sealed twice differs)", () => {
    const kp = kemKeyPairFromSeed(seed);
    expect(sealNote(kp.publicKey, opening, cm)).not.toEqual(sealNote(kp.publicKey, opening, cm));
  });

  it("returns null for someone else's note (trial decryption)", () => {
    const alice = kemKeyPairFromSeed(seed);
    const bob = kemKeyPairFromSeed(new Uint8Array(32).fill(9));
    expect(openNote(bob.secretKey, sealNote(alice.publicKey, opening, cm), cm)).toBeNull();
  });

  it("binds the ciphertext to its commitment (AAD)", () => {
    const kp = kemKeyPairFromSeed(seed);
    const sealed = sealNote(kp.publicKey, opening, cm);
    expect(openNote(kp.secretKey, sealed, new Uint8Array(32).fill(1))).toBeNull();
  });

  it("rejects tampering in either the KEM or AEAD part", () => {
    const kp = kemKeyPairFromSeed(seed);
    for (const idx of [5, XWING_CIPHERTEXT_BYTES - 1, XWING_CIPHERTEXT_BYTES + 3]) {
      const sealed = sealNote(kp.publicKey, opening, cm);
      sealed[idx]! ^= 0x01;
      expect(openNote(kp.secretKey, sealed, cm)).toBeNull();
    }
  });

  it("rejects truncated input", () => {
    const kp = kemKeyPairFromSeed(seed);
    expect(openNote(kp.secretKey, new Uint8Array(100), cm)).toBeNull();
  });
});
