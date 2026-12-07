import { describe, expect, it } from "vitest";
import { type KeyScope, LEGACY_POOL_V1, accountFromEntropy, agentAccountFromEntropy } from "../src/account";
import {
  type AgentPolicySpec,
  agentAccountFromCredential,
  agentPolicy,
  agentPolicyHash,
  decodeAgentCredential,
  encodeAgentCredential,
  issueAgentCredential,
} from "../src/agent";
import { paramsHash, policyHash } from "../src/policy";

const SCOPE: KeyScope = { network: "testnet", pool: "0xa6b1874d36aA7C0EED8D70191f3686839336aCEA" };
const AMD = "0x71178bac73cbeb415514eb542a8995b82669778d" as const;
const AMZN = "0x5884ad2f920c162cfbbacc88c9c51aa75ec09e02" as const;
const ROUTE = `0x${"00".repeat(12)}5884ad2f920c162cfbbacc88c9c51aa75ec09e02${"00".repeat(12)}71178bac73cbeb415514eb542a8995b82669778d${"00".repeat(30)}0bb8${"00".repeat(31)}3c${"00".repeat(32)}` as const;
const SPEC: AgentPolicySpec = {
  assets: [
    { token: AMD, maxIn: 2n * 10n ** 16n, maxFee: 2n * 10n ** 15n },
    { token: AMZN, maxIn: 2n * 10n ** 16n, maxFee: 2n * 10n ** 15n },
  ],
  routes: [ROUTE],
  expiryEpoch: 20800,
  ticketsPerEpoch: 3,
};
const entropy = new Uint8Array(32).fill(9);

describe("agent credentials", () => {
  it("give the agent exactly agent i's keys and the owner's policy hash", () => {
    const c = issueAgentCredential(entropy, SCOPE, 2, SPEC);
    const fromPhrase = agentAccountFromEntropy(entropy, SCOPE, 2);
    const fromCred = agentAccountFromCredential(c);
    expect(fromCred.spend).toEqual(fromPhrase.spend);
    expect(fromCred.kem.publicKey).toEqual(fromPhrase.kem.publicKey);
    expect(c.ownerNpk).toBe(accountFromEntropy(entropy, SCOPE).spend.npk);
    expect(agentPolicyHash(c)).toBe(policyHash(c.ownerNpk, paramsHash(agentPolicy(SPEC))));
    // The owner's spend key is not in it.
    expect(encodeAgentCredential(c)).not.toContain(accountFromEntropy(entropy, SCOPE).spend.sk.toString(16));
  });

  it("round-trips through the text form", () => {
    const c = issueAgentCredential(entropy, SCOPE, 0, SPEC);
    const back = decodeAgentCredential(encodeAgentCredential(c));
    expect(back).toEqual({ ...c, pool: c.pool.toLowerCase() });
  });

  it("refuses anything malformed", () => {
    const good = JSON.parse(encodeAgentCredential(issueAgentCredential(entropy, SCOPE, 0, SPEC)));
    const bad = (mut: (j: any) => void) => {
      const j = structuredClone(good);
      mut(j);
      return () => decodeAgentCredential(JSON.stringify(j));
    };
    expect(() => decodeAgentCredential("nope")).toThrow(/not JSON/);
    expect(bad((j) => (j.type = "x"))).toThrow(/not a Shorproof/);
    expect(bad((j) => (j.version = 2))).toThrow(/version/);
    expect(bad((j) => (j.extra = 1))).toThrow(/unexpected/);
    expect(bad((j) => delete j.policy)).toThrow(/missing/);
    expect(bad((j) => (j.sk = "0x0"))).toThrow(/sk/);
    expect(bad((j) => (j.sk = `0x${"f".repeat(64)}`))).toThrow(/out of field/);
    expect(bad((j) => (j.kemSeed = "0x00"))).toThrow(/kemSeed/);
    expect(bad((j) => (j.policy.assets[0].maxIn = "-1"))).toThrow(/maxIn/);
    expect(bad((j) => (j.policy.assets[0].maxIn = (1n << 128n).toString()))).toThrow(/u128/);
    expect(bad((j) => (j.policy.ticketsPerEpoch = 0))).toThrow(/ticket/);
    expect(bad((j) => (j.policy.routes = ["0x" + "00".repeat(1025)]))).toThrow(/route/);
    expect(bad((j) => (j.pool = "0x" + "00".repeat(20)))).toThrow(/zero address/);
    expect(bad((j) => (j.network = "devnet"))).toThrow(/network/);
  });

  it("can't be issued for Pool v1", () => {
    expect(() => issueAgentCredential(entropy, LEGACY_POOL_V1, 0, SPEC)).toThrow(/no agent/);
  });
});
