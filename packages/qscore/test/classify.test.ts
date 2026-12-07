import { describe, expect, it } from "vitest";
import { accountKind, exposureStatus, isKeylessAddress, usdValue, verdictFor, formatUsd } from "../src/classify";
import { shareText } from "../src/share";

const n = (nonce: number | null) => ({ chainId: 1, name: "x", nonce });

describe("accountKind", () => {
  it("treats empty code as EOA", () => {
    expect(accountKind("0x")).toBe("eoa");
    expect(accountKind(undefined)).toBe("eoa");
  });
  it("detects EIP-7702 delegated EOAs", () => {
    expect(accountKind("0xef0100" + "ab".repeat(20))).toBe("eoa-7702");
    expect(accountKind("0xEF0100" + "ab".repeat(20))).toBe("eoa-7702");
  });
  it("treats other code as contract", () => {
    expect(accountKind("0x6080604052")).toBe("contract");
  });
});

describe("exposureStatus", () => {
  it("is exposed when any chain has nonce > 0", () => {
    expect(exposureStatus("eoa", [n(0), n(3)])).toBe("exposed");
  });
  it("is not-observed (never 'safe') when all nonces are 0", () => {
    expect(exposureStatus("eoa", [n(0), n(0)])).toBe("not-observed");
  });
  it("does not treat RPC failures as exposure", () => {
    expect(exposureStatus("eoa", [n(null), n(0)])).toBe("not-observed");
  });
  it("7702 EOAs are still keyed by the EOA", () => {
    expect(exposureStatus("eoa-7702", [n(1)])).toBe("exposed");
  });
  it("contracts are classified separately", () => {
    expect(exposureStatus("contract", [n(5)])).toBe("contract");
  });
  it("never calls a keyless address exposed, even with a nonce (Base's zero address has nonce 8)", () => {
    expect(exposureStatus("eoa", [n(0), n(8)], "0x0000000000000000000000000000000000000000")).toBe("keyless");
    expect(exposureStatus("contract", [n(0)], "0x0000000000000000000000000000000000000064")).toBe("keyless");
  });
  it("still classifies ordinary addresses by nonce", () => {
    expect(exposureStatus("eoa", [n(1)], "0x00000000219ab540356cBB839Cbe05303d7705Fa")).toBe("exposed");
  });
});

describe("isKeylessAddress", () => {
  it("matches zero, dead, precompile and ArbOS addresses", () => {
    for (const a of [
      "0x0000000000000000000000000000000000000000",
      "0x000000000000000000000000000000000000dEaD",
      "0x0000000000000000000000000000000000000001",
      "0x00000000000000000000000000000000000A4B05",
      "0xdEAD000000000000000042069420694206942069",
    ]) expect(isKeylessAddress(a)).toBe(true);
  });
  it("does not match vanity addresses with a few leading zero bytes", () => {
    expect(isKeylessAddress("0x00000000000000ADc04C56Bf30aC9d3c0aAF14dC")).toBe(false);
    expect(isKeylessAddress("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045")).toBe(false);
  });
});

describe("usdValue", () => {
  it("computes 1.5 tokens at $345.44 (8-dec feed)", () => {
    expect(usdValue(1_500000000000000000n, 18, 34544000000n, 8)).toBeCloseTo(518.16, 2);
  });
  it("handles 6-decimal stablecoins", () => {
    expect(usdValue(2_500_000n, 6, 100000000n, 8)).toBe(2.5);
  });
  it("returns 0 for zero or negative inputs", () => {
    expect(usdValue(0n, 18, 1n, 8)).toBe(0);
    expect(usdValue(1n, 18, -1n, 8)).toBe(0);
  });
});

describe("copy never claims safety", () => {
  it("no verdict says 'safe' or 'quantum-proof'", () => {
    for (const s of ["exposed", "not-observed", "contract", "keyless"] as const) {
      const v = verdictFor(s, 1234);
      const text = `${v.headline} ${v.detail} ${shareText({ status: s, totalUsd: 1234 })}`.toLowerCase();
      expect(text).not.toMatch(/\bsafe\b|quantum-proof|guarantee/);
    }
  });
  it("formats usd", () => {
    expect(formatUsd(1234.5)).toBe("$1,234.50");
    expect(formatUsd(25_000)).toBe("$25,000");
    expect(formatUsd(2_500_000)).toBe("$2.50M");
  });
});
