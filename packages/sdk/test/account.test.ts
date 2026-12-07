import { describe, expect, it } from "vitest";
import { mnemonicToSeedSync } from "@scure/bip39";
import { mnemonicToAccount } from "viem/accounts";
import {
  LEGACY_POOL_V1,
  accountFromEntropy,
  accountFromPhrase,
  addressOf,
  encodeAccountAddress,
  isLegacyScope,
  agentAccountFromEntropy,
  type KeyScope,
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

const POOL_A: KeyScope = { network: "testnet", pool: "0x00000000000000000000000000000000000000a1" };
const POOL_B: KeyScope = { network: "testnet", pool: "0x00000000000000000000000000000000000000b2" };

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
    const a = accountFromPhrase(p, POOL_A);
    const b = accountFromPhrase(p, POOL_A);
    expect(a.spend).toEqual(b.spend);
    expect(a.kem.publicKey).toEqual(b.kem.publicKey);
    expect(a.spend.sk > 0n && a.spend.sk < FIELD_MODULUS).toBe(true);
  });

  it("pins the legacy Pool v1 derivation (changing it would orphan every v1 user's notes)", () => {
    const t = accountFromEntropy(new Uint8Array(32), LEGACY_POOL_V1);
    expect(t.spend.sk.toString(16)).toMatchInlineSnapshot(`"18a3f3eee23e7dabb77c9c4697101f3aa6298be159fd79d64f8efd0ebaba6ece"`);
    expect(bytesToHex(t.kem.publicKey.subarray(0, 16))).toMatchInlineSnapshot(`"0xf7dba98918254cd202b9db3849fa001b"`);
  });

  it("pins the per-pool and agent derivations", () => {
    const t = accountFromEntropy(new Uint8Array(32), POOL_A);
    expect(t.spend.sk.toString(16)).toMatchInlineSnapshot(`"26804b79fb3554384b1ff3a0755d2b7ccf8802032566459fd562ed6677cd707c"`);
    expect(bytesToHex(t.kem.publicKey.subarray(0, 16))).toMatchInlineSnapshot(`"0x3a935cb89c72bb22b5b5a932534649d9"`);
    const m = accountFromEntropy(new Uint8Array(32), { network: "mainnet", pool: POOL_A.pool });
    expect(m.spend.sk.toString(16)).toMatchInlineSnapshot(`"12765e85c820f1d0f574ed872a045b6212a555fa05fdf2d0a7bbff6538f29967"`);
    const ag = agentAccountFromEntropy(new Uint8Array(32), POOL_A, 0);
    expect(ag.spend.sk.toString(16)).toMatchInlineSnapshot(`"1fc9f1aef6670bf58639f04eb210bcc75e215128a0ead9cc45b0cc1476b974f0"`);
    expect(bytesToHex(ag.kem.publicKey.subarray(0, 16))).toMatchInlineSnapshot(`"0x74d18488166df6bba44dc2c506559728"`);
  });

  it("only Pool v1's own address selects the legacy keys", () => {
    const e = new Uint8Array(32);
    const v1 = accountFromEntropy(e, LEGACY_POOL_V1);
    expect(accountFromEntropy(e, { network: "testnet", pool: LEGACY_POOL_V1.pool.toLowerCase() as `0x${string}` }).spend).toEqual(v1.spend);
    expect(isLegacyScope(LEGACY_POOL_V1)).toBe(true);
    // The same address on mainnet is just another per-pool scope.
    const m = { network: "mainnet", pool: LEGACY_POOL_V1.pool } as const;
    expect(isLegacyScope(m)).toBe(false);
    expect(accountFromEntropy(e, m).spend.sk).not.toBe(v1.spend.sk);
    expect(accountFromEntropy(e, POOL_A).spend.sk).not.toBe(v1.spend.sk);
    expect(() => agentAccountFromEntropy(e, LEGACY_POOL_V1, 0)).toThrow(/no agent/);
  });

  it("refuses bare network names, bad pool addresses and bad agent indices", () => {
    const e = new Uint8Array(32);
    for (const bare of ["testnet", "mainnet"]) {
      expect(() => accountFromEntropy(e, bare as unknown as KeyScope)).toThrow(/per pool/);
      expect(() => decodeAddress("tshor1qqqq", bare as unknown as KeyScope)).toThrow(/per pool/);
    }
    expect(() => accountFromEntropy(e, { network: "testnet", pool: `0x${"00".repeat(20)}` })).toThrow(/zero address/);
    expect(() => accountFromEntropy(e, { network: "testnet", pool: "0x1234" as `0x${string}` })).toThrow(/20-byte/);
    for (const i of [-1, 1.5, 2 ** 32]) expect(() => agentAccountFromEntropy(e, POOL_A, i)).toThrow(/u32/);
    expect(() => agentAccountFromEntropy(e, "testnet" as unknown as KeyScope, 0)).toThrow(/per pool/);
  });

  it("treats the pool address case-insensitively", () => {
    const e = crypto.getRandomValues(new Uint8Array(32));
    const lower = accountFromEntropy(e, { network: "testnet", pool: POOL_A.pool.toLowerCase() as `0x${string}` });
    expect(lower.spend).toEqual(accountFromEntropy(e, POOL_A).spend);
  });

  it("gives unrelated keys in every scope (a hatch claim in one pool never exposes another)", () => {
    const entropy = crypto.getRandomValues(new Uint8Array(32));
    const scopes = [
      accountFromEntropy(entropy, LEGACY_POOL_V1),
      accountFromEntropy(entropy, POOL_A),
      accountFromEntropy(entropy, POOL_B),
      accountFromEntropy(entropy, { network: "mainnet", pool: POOL_A.pool }),
      agentAccountFromEntropy(entropy, POOL_A, 0),
      agentAccountFromEntropy(entropy, POOL_A, 1),
      agentAccountFromEntropy(entropy, POOL_B, 0),
    ];
    for (let i = 0; i < scopes.length; i++)
      for (let j = i + 1; j < scopes.length; j++) {
        for (const k of ["sk", "auth", "nk", "npk"] as const) expect(scopes[i]!.spend[k]).not.toBe(scopes[j]!.spend[k]);
        expect(scopes[i]!.kem.publicKey).not.toEqual(scopes[j]!.kem.publicKey);
      }
  });

  it("gives keys unrelated to an Ethereum wallet made from the same words", () => {
    const eth = mnemonicToAccount(ZERO_PHRASE);
    const a = accountFromPhrase(ZERO_PHRASE, LEGACY_POOL_V1);
    const ethKey = BigInt(bytesToHex(eth.getHdKey().privateKey!));
    const bip39Seed = BigInt(bytesToHex(mnemonicToSeedSync(ZERO_PHRASE).subarray(0, 32)));
    for (const k of [a.spend.sk, a.spend.nk, a.spend.auth]) {
      expect(k).not.toBe(ethKey);
      expect(k).not.toBe(bip39Seed % FIELD_MODULUS);
    }
  });

  it("X-Wing keys from the phrase open notes sealed to the address", () => {
    const a = accountFromPhrase(generateRecoveryPhrase(), POOL_A);
    const cm = new Uint8Array(32).fill(7);
    const ct = sealNote(addressOf(a).kemPublicKey, new Uint8Array([1, 2, 3]), cm);
    expect(openNote(a.kem.secretKey, ct, cm)).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe("Shorproof address", () => {
  const phrase = generateRecoveryPhrase();
  const a = accountFromPhrase(phrase, LEGACY_POOL_V1);
  const addr = addressOf(a);

  it("round-trips with the network prefix", () => {
    const s = encodeAddress(addr, LEGACY_POOL_V1);
    expect(s.startsWith("tshor1")).toBe(true);
    expect(encodeAccountAddress(a)).toBe(s);
    const back = decodeAddress(s, LEGACY_POOL_V1);
    expect(back.npk).toBe(addr.npk);
    expect(back.kemPublicKey).toEqual(addr.kemPublicKey);
    expect(back.pool).toBe(LEGACY_POOL_V1.pool);
    const main = accountFromPhrase(phrase, { network: "mainnet", pool: POOL_A.pool });
    expect(encodeAccountAddress(main).startsWith("shor1")).toBe(true);
  });

  it("an account's address can't be encoded for another pool", () => {
    const pa = accountFromPhrase(phrase, POOL_A);
    expect(() => encodeAddress(addressOf(pa), POOL_B)).toThrow(/different pool/);
    expect(() => encodeAddress(addressOf(a), POOL_A)).toThrow(/different pool/);
    expect(() => encodeAddress(addressOf(pa), { network: "mainnet", pool: POOL_A.pool })).toThrow(/different pool/); // same address, other network
    expect(decodeAddress(encodeAccountAddress(pa), POOL_A).npk).toBe(pa.spend.npk);
  });

  it("a pool address names its pool and is refused by any other pool or by Pool v1", () => {
    const pa = addressOf(accountFromEntropy(crypto.getRandomValues(new Uint8Array(32)), POOL_A));
    const s = encodeAddress(pa, POOL_A);
    const back = decodeAddress(s, POOL_A);
    expect(back.npk).toBe(pa.npk);
    expect(back.kemPublicKey).toEqual(pa.kemPublicKey);
    expect(back.pool).toBe(POOL_A.pool.toLowerCase());
    expect(decodeAddress(s, { network: "testnet", pool: POOL_A.pool.toLowerCase() as `0x${string}` }).npk).toBe(pa.npk);
    expect(() => decodeAddress(s, POOL_B)).toThrow(/different pool/);
    expect(() => decodeAddress(s, LEGACY_POOL_V1)).toThrow(/newer pool/);
    expect(() => decodeAddress(encodeAddress(addr, LEGACY_POOL_V1), POOL_A)).toThrow(/Pool v1/);
    // A v1 address decoded for mainnet: refused (mainnet has no legacy pool).
    expect(() => decodeAddress(encodeAddress(addr, LEGACY_POOL_V1).replace(/^tshor/, "shor"), { network: "mainnet", pool: LEGACY_POOL_V1.pool })).toThrow();
  });

  it("survives pasting with line breaks and capitals", () => {
    const s = encodeAddress(addr, LEGACY_POOL_V1);
    const mangled = s.toUpperCase().replace(/(.{60})/g, "$1\n");
    expect(decodeAddress(mangled, LEGACY_POOL_V1).npk).toBe(addr.npk);
  });

  it("rejects the wrong network, truncation and single-character typos", () => {
    const s = encodeAddress(addr, LEGACY_POOL_V1);
    expect(() => decodeAddress(s, { network: "mainnet", pool: POOL_A.pool })).toThrow(/testnet address/);
    expect(() => decodeAddress(s.slice(0, -10), LEGACY_POOL_V1)).toThrow();
    const i = 500;
    const typo = s.slice(0, i) + (s[i] === "q" ? "p" : "q") + s.slice(i + 1);
    expect(() => decodeAddress(typo, LEGACY_POOL_V1)).toThrow(/checksum/);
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
