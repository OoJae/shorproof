import { describe, expect, it } from "vitest";
import {
  MerkleTree,
  deriveKeys,
  epochTicket,
  noteCommitment,
  nullifier,
  paramsHash,
  partialCommitment,
  policyHash,
  recoverChangeValue,
  swapChangeHint,
  swapOutputs,
  swapRho,
  type AgentPolicy,
  type Note,
} from "../src";

// Values printed by `nargo test --package swap print_agent_fixture --show-output`
// (circuits/swap/src/main.nr): the same agent swap, recomputed here in TypeScript.
const NOIR = {
  root: 0x0ed784089ef7e64936a338097ea88255117e31db3084e305531be30ca9c791c5n,
  nullifiers: [
    0x2c4decb1e75e90717d24c9df71c22df7aaf9c67266c8f2d9def487d167511ab2n,
    0x090005815c6baaf6b193172c39a184d9055003eadf6bb8a8c643bb7ade7ec940n,
  ],
  changeCommitment: 0x06f42fb4b8893495a30643f21fe7b457633e9a8efdd776b644abc2589696609fn,
  changeHint: 0x10809cc1a90e3863edc181f8bbf0801677decb3d4f9d4c3e4aff79f7eb28cb17n,
  outPartial: 0x0c428157b785f8746eb7b0ad331f231aecbae7819af6a1b54c46b93def0150fdn,
  ticket: 0x0a2ffe30108234e33784f6454f520b3de27944f9b4040c3d4210befa8d94160bn,
  policy: 0x013e977293a1b780d74776b41d3dce69eae84ee60757475e7e254c3459f6cb55n,
};

const TSLA = 0xc9f9c86933092bbbfff3ccb4b105a4a94bf3bd4en;
const AMD = 0x71178bac73cbeb415514eb542a8995b82669778dn;
const EPOCH = 20429;

describe("swap derivations match circuits/swap", () => {
  const owner = deriveKeys(0x1234n);
  const agent = deriveKeys(0x7777n);
  const policy: AgentPolicy = {
    assets: [
      { asset: TSLA, maxIn: 50n, maxFee: 2n },
      { asset: AMD, maxIn: 50n, maxFee: 2n },
    ],
    routes: [0x1234567n],
    expiryEpoch: EPOCH + 30,
    ticketsPerEpoch: 5,
  };
  const p = policyHash(owner.npk, paramsHash(policy));
  const n0: Note = { npk: agent.npk, asset: TSLA, value: 100n, rho: 0xaan, policyHash: p };
  const n1: Note = { npk: agent.npk, asset: TSLA, value: 0n, rho: 0xbbn, policyHash: p };

  it("policy hash", () => expect(p).toBe(NOIR.policy));

  it("root and nullifiers", () => {
    const tree = new MerkleTree();
    tree.insert(noteCommitment(n0));
    expect(tree.root()).toBe(NOIR.root);
    expect(nullifier(agent.nk, noteCommitment(n0), 0)).toBe(NOIR.nullifiers[0]);
    expect(nullifier(agent.nk, noteCommitment(n1), 1)).toBe(NOIR.nullifiers[1]);
  });

  it("outputs and ticket", () => {
    const nf0 = NOIR.nullifiers[0]!;
    const { change, out } = swapOutputs(agent, nf0, p, TSLA, 59n, AMD, 38n);
    expect(noteCommitment(change)).toBe(NOIR.changeCommitment);
    expect(partialCommitment(out.npk, out.rho, out.policyHash)).toBe(NOIR.outPartial);
    expect(out.rho).toBe(swapRho(agent.nk, nf0, 1));
    expect(epochTicket(agent.nk, EPOCH, 2n)).toBe(NOIR.ticket);
  });

  it("change hint: matches the circuit and opens only with the right nk", () => {
    const nf0 = NOIR.nullifiers[0]!;
    expect(swapChangeHint(agent.nk, nf0, 59n)).toBe(NOIR.changeHint);
    expect(recoverChangeValue(agent.nk, nf0, NOIR.changeHint)).toBe(59n);
    // Anyone else gets a field element far outside u128 (probability of a false hit ~2^-126).
    expect(recoverChangeValue(owner.nk, nf0, NOIR.changeHint)).toBeNull();
    expect(recoverChangeValue(agent.nk, NOIR.nullifiers[1]!, NOIR.changeHint)).toBeNull();
  });
});
