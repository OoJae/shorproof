/**
 * A second joinsplit for the hash-based proof spike (docs/spikes/CONSTRAINTS.md), unlike the one in
 * circuits/joinsplit/Prover.toml: an owner takes two notes back from an agent and merges them. Two real Merkle
 * paths, the policy branch, and nothing leaves the pool. Test keys only.
 *   pnpm --filter @shorproof/sdk exec tsx scripts/make-whir-merge-input.ts
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { MerkleTree, assetField, buildJoinsplit, deriveKeys, hexToBytes, noteCommitment, policyHash, type Hex, type Note } from "../src";

const out = join(dirname(fileURLToPath(import.meta.url)), "../../../rust/whir-spike/constraints/joinsplit-merge.toml");
const E18 = 10n ** 18n;
const agent = deriveKeys(0x5678n);
const owner = { ownerSk: 0x1234n, paramsHash: 0x77n };
const ownerNpk = deriveKeys(owner.ownerSk).npk;
const asset = assetField("0x0000000000000000000000000000000000007001" as Hex);
const policy = policyHash(ownerNpk, owner.paramsHash);
const note = (npk: bigint, value: bigint, rho: bigint, p = 0n): Note => ({ npk, asset, value, rho, policyHash: p });

const inputs = [
  { note: note(agent.npk, 25n * E18, 0x1an, policy), position: 3 },
  { note: note(agent.npk, 17n * E18 + 1n, 0x1bn, policy), position: 6 },
] as const;
const tree = new MerkleTree();
for (let i = 0; i < 9; i++) {
  const ours = inputs.find((x) => x.position === i);
  tree.insert(noteCommitment(ours?.note ?? note(deriveKeys(0x9000n + BigInt(i)).npk, E18, BigInt(i))));
}
const address = (x: string) => `0x${x.padStart(40, "0")}` as Hex;
const { proverToml } = buildJoinsplit({
  keys: agent,
  owner,
  tree,
  asset,
  inputs: [inputs[0], inputs[1]],
  outputs: [note(ownerNpk, 41n * E18 + 1n, 0x2an), note(ownerNpk, 0n, 0x2bn)],
  publicOut: 0n,
  fee: E18,
  ext: {
    chainId: 31337n,
    pool: address("5001"),
    recipient: address("0"),
    relayer: address("beef"),
    deadline: (1n << 64n) - 1n,
    encryptedOutputs: [hexToBytes("0xc0ffee03"), hexToBytes("0xc0ffee04")],
  },
});
writeFileSync(out, proverToml.replace(/^#.*$/m, "# Written by packages/sdk/scripts/make-whir-merge-input.ts. Test keys only."));
console.log("wrote", out.split("/").slice(-3).join("/"));
