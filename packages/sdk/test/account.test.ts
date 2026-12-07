import { describe, expect, it } from "vitest";
import { mnemonicToSeedSync } from "@scure/bip39";
import { mnemonicToAccount } from "viem/accounts";
import {
  accountFromEntropy,
  accountFromPhrase,
  addressOf,
  decodeAddress,
  encodeAddress,
  entropyToPhrase,
  generateRecoveryPhrase,
  isValidRecoveryPhrase,
  phraseToEntropy,
} from "../src/account";
import { FIELD_MODULUS } from "../src/crypto/poseidon2";
import { openNote, sealNote } from "../src/crypto/kem";
import { bytesToHex } from "../src/joinsplit";
import { DEFAULT_SCRYPT, isVault, openVault, sealVault, WrongPasswordError } from "../src/vault";

// BIP-39 test vector (Trezor): entropy 0x00…00 (32 bytes) → "abandon ×23 art".
const ZERO_PHRASE = `${"abandon ".repeat(23)}art`;
const FAST_SCRYPT = { N: 2 ** 14, r: 8, p: 1 };

describe("recovery phrase", () => {
  it("is 24 valid words, fresh each time", () => {
    const a = generateRecoveryPhrase();
    const b = generateRecoveryPhrase();
    expect(a.split(" ")).toHaveLength(24);
    expect(isValidRecoveryPhrase(a)).toBe(true);
    expect(a).not.toBe(b);
  });

  it("round-trips entropy and matches the BIP-39 reference vector", () => {
    expect(entropyToPhrase(new Uint8Array(32))).toBe(ZERO_PHRASE);
    expect(bytesToHex(phraseToEntropy(ZERO_PHRASE))).toBe(`0x${"00".repeat(32)}`);
    const p = generateRecoveryPhrase();
    expect(entropyToPhrase(phraseToEntropy(p))).toBe(p);
  });

  it("tolerates capitals and stray whitespace, rejects typos and 12-word phrases", () => {
    const p = generateRecoveryPhrase();
    expect(isValidRecoveryPhrase(`  ${p.toUpperCase().replaceAll(" ", "\n  ")} `)).toBe(true);
    const words = p.split(" ");
    words[5] = words[5] === "zoo" ? "zone" : "zoo";
    expect(isValidRecoveryPhrase(words.join(" "))).toBe(false);
    expect(() => phraseToEntropy(`${"abandon ".repeat(11)}about`)).toThrow(/24 words/);
  });
});

describe("account derivation", () => {
  it("is deterministic and recoverable from the phrase alone", () => {
    const p = generateRecoveryPhrase();
    const a = accountFromPhrase(p, "testnet");
    const b = accountFromPhrase(p, "testnet");
    expect(a.spend).toEqual(b.spend);
    expect(a.kem.publicKey).toEqual(b.kem.publicKey);
    expect(a.spend.sk > 0n && a.spend.sk < FIELD_MODULUS).toBe(true);
  });

  it("pins the derivation (changing it would orphan every user's notes)", () => {
    const t = accountFromEntropy(new Uint8Array(32), "testnet");
    expect(t.spend.sk.toString(16)).toMatchInlineSnapshot(`"18a3f3eee23e7dabb77c9c4697101f3aa6298be159fd79d64f8efd0ebaba6ece"`);
    expect(bytesToHex(t.kem.publicKey.subarray(0, 16))).toMatchInlineSnapshot(`"0xf7dba98918254cd202b9db3849fa001b"`);
    const m = accountFromEntropy(new Uint8Array(32), "mainnet");
    expect(m.spend.sk.toString(16)).toMatchInlineSnapshot(`"dc8d33e3b7fe5cdf69b72a44a1e8598da3cb178b3f4441e2f01eeca0a4a08a"`);
    expect(bytesToHex(m.kem.publicKey.subarray(0, 16))).toMatchInlineSnapshot(`"0xd850c1a5502613610a5002a957d7cfa1"`);
  });

  it("gives unrelated keys on testnet and mainnet (a hatch claim on one never exposes the other)", () => {
    const entropy = crypto.getRandomValues(new Uint8Array(32));
    const t = accountFromEntropy(entropy, "testnet");
    const m = accountFromEntropy(entropy, "mainnet");
    for (const k of ["sk", "auth", "nk", "npk"] as const) expect(t.spend[k]).not.toBe(m.spend[k]);
    expect(t.kem.publicKey).not.toEqual(m.kem.publicKey);
  });

  it("gives keys unrelated to an Ethereum wallet made from the same words", () => {
    const eth = mnemonicToAccount(ZERO_PHRASE);
    const a = accountFromPhrase(ZERO_PHRASE, "testnet");
    const ethKey = BigInt(bytesToHex(eth.getHdKey().privateKey!));
    const bip39Seed = BigInt(bytesToHex(mnemonicToSeedSync(ZERO_PHRASE).subarray(0, 32)));
    for (const k of [a.spend.sk, a.spend.nk, a.spend.auth]) {
      expect(k).not.toBe(ethKey);
      expect(k).not.toBe(bip39Seed % FIELD_MODULUS);
    }
  });

  it("X-Wing keys from the phrase open notes sealed to the address", () => {
    const a = accountFromPhrase(generateRecoveryPhrase(), "testnet");
    const cm = new Uint8Array(32).fill(7);
    const ct = sealNote(addressOf(a).kemPublicKey, new Uint8Array([1, 2, 3]), cm);
    expect(openNote(a.kem.secretKey, ct, cm)).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe("Shorproof address", () => {
  const a = accountFromPhrase(generateRecoveryPhrase(), "testnet");
  const addr = addressOf(a);

  it("round-trips with the network prefix", () => {
    const s = encodeAddress(addr, "testnet");
    expect(s.startsWith("tshor1")).toBe(true);
    const back = decodeAddress(s, "testnet");
    expect(back.npk).toBe(addr.npk);
    expect(back.kemPublicKey).toEqual(addr.kemPublicKey);
    expect(encodeAddress(addr, "mainnet").startsWith("shor1")).toBe(true);
  });

  it("survives pasting with line breaks and capitals", () => {
    const s = encodeAddress(addr, "testnet");
    const mangled = s.toUpperCase().replace(/(.{60})/g, "$1\n");
    expect(decodeAddress(mangled, "testnet").npk).toBe(addr.npk);
  });

  it("rejects the wrong network, truncation and single-character typos", () => {
    const s = encodeAddress(addr, "testnet");
    expect(() => decodeAddress(s, "mainnet")).toThrow(/testnet address/);
    expect(() => decodeAddress(s.slice(0, -10), "testnet")).toThrow();
    const i = 500;
    const typo = s.slice(0, i) + (s[i] === "q" ? "p" : "q") + s.slice(i + 1);
    expect(() => decodeAddress(typo, "testnet")).toThrow(/checksum/);
  });
});

describe("vault", () => {
  it("opens with the right password only", async () => {
    const entropy = crypto.getRandomValues(new Uint8Array(32));
    const v = await sealVault(entropy, "correct horse battery", FAST_SCRYPT);
    expect(isVault(JSON.parse(JSON.stringify(v)))).toBe(true);
    expect(await openVault(v, "correct horse battery")).toEqual(entropy);
    await expect(openVault(v, "correct horse batterY")).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it("detects tampering and refuses unsafe parameters", async () => {
    const v = await sealVault(new Uint8Array(32).fill(1), "a long enough password", FAST_SCRYPT);
    const flipped = { ...v, ct: (v.ct.slice(0, -2) + (v.ct.endsWith("00") ? "01" : "00")) as typeof v.ct };
    await expect(openVault(flipped, "a long enough password")).rejects.toBeInstanceOf(WrongPasswordError);
    await expect(openVault({ ...v, kdf: { ...v.kdf, N: 2 ** 24 } }, "a long enough password")).rejects.toThrow(/unsafe/);
    await expect(openVault({ ...v, kdf: { ...v.kdf, N: 2 } }, "a long enough password")).rejects.toThrow(/unsafe/);
  });

  it("rejects short passwords and uses phone-friendly defaults", async () => {
    await expect(sealVault(new Uint8Array(32), "short")).rejects.toThrow(/at least/);
    expect(DEFAULT_SCRYPT.N * DEFAULT_SCRYPT.r * 128).toBeLessThanOrEqual(64 * 2 ** 20);
  });
});
