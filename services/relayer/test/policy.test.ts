import { describe, expect, it } from "vitest";
import { RelayError, encodeRelayTransaction, parseRelayTransaction, type RelayTransaction } from "@shorproof/sdk";
import type { RelayerConfig } from "../src/config";
import { checkPolicy } from "../src/policy";

const RELAYER = "0x00000000000000000000000000000000000000AA";
const TOKEN = "0xc9f9c86933092bbbfff3ccb4b105a4a94bf3bd4e";
const cfg: RelayerConfig = {
  privateKey: "0x01",
  rpcUrl: "",
  chainId: 46630,
  pool: "0x88142abade2578a45ff5dbc20fdd46f530a0af8c",
  port: 0,
  minFees: { [TOKEN]: 100n },
  defaultMinFee: 0n,
  minDeadlineSeconds: 120,
  maxQueued: 8,
  minEthBalanceWei: 0n,
  allowedOrigin: "*",
};
const now = 1_800_000_000;
const base: RelayTransaction = {
  proof: "0x1234",
  root: 1n,
  nullifiers: [2n, 3n],
  commitments: [4n, 5n],
  token: TOKEN,
  publicOut: 10n,
  fee: 100n,
  recipient: "0x00000000000000000000000000000000000000bb",
  relayer: RELAYER.toLowerCase() as `0x${string}`,
  deadline: BigInt(now + 3600),
  encryptedOutputs: ["0xaa", "0xbb"],
};

const status = (f: () => void) => {
  try {
    f();
  } catch (e) {
    return e instanceof RelayError ? e.status : -1;
  }
  return 0;
};

describe("relay request parsing", () => {
  it("round-trips the wire format", () => {
    expect(parseRelayTransaction(JSON.parse(JSON.stringify(encodeRelayTransaction(base))))).toEqual(base);
  });

  it("rejects malformed and oversized input", () => {
    const enc = encodeRelayTransaction(base);
    expect(status(() => parseRelayTransaction(null))).toBe(400);
    expect(status(() => parseRelayTransaction({ ...enc, nullifiers: ["1"] }))).toBe(400);
    expect(status(() => parseRelayTransaction({ ...enc, fee: "-1" }))).toBe(400);
    expect(status(() => parseRelayTransaction({ ...enc, fee: (1n << 128n).toString() }))).toBe(400);
    expect(status(() => parseRelayTransaction({ ...enc, recipient: "0x1234" }))).toBe(400);
    expect(status(() => parseRelayTransaction({ ...enc, proof: "0x" + "00".repeat(16 * 1024 + 1) }))).toBe(413);
    expect(status(() => parseRelayTransaction({ ...enc, proof: "0xabc" }))).toBe(400);
  });
});

describe("relayer policy", () => {
  it("accepts a well-formed paid request", () => {
    expect(status(() => checkPolicy(base, cfg, RELAYER, now))).toBe(0);
  });
  it("requires the fee to be bound to this relayer", () => {
    expect(status(() => checkPolicy({ ...base, relayer: "0x00000000000000000000000000000000000000cc" }, cfg, RELAYER, now))).toBe(422);
  });
  it("enforces the per-token minimum fee", () => {
    expect(status(() => checkPolicy({ ...base, fee: 99n }, cfg, RELAYER, now))).toBe(422);
  });
  it("needs time to land before the deadline", () => {
    expect(status(() => checkPolicy({ ...base, deadline: BigInt(now + 60) }, cfg, RELAYER, now))).toBe(422);
  });
  it("needs a recipient for unshields", () => {
    expect(
      status(() => checkPolicy({ ...base, recipient: "0x0000000000000000000000000000000000000000" }, cfg, RELAYER, now)),
    ).toBe(422);
  });
});
