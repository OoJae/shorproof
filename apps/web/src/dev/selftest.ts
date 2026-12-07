/**
 * Dev-only prover self-test (not imported by the app, so it never ships in a build):
 * a synthetic 2-in/2-out joinsplit over a local tree, proved in the worker, with the proof's
 * public inputs checked against the SDK's. Run from the console on the dev server:
 *   const m = await import("/src/dev/selftest.ts"); await m.selftest()
 */
import {
  accountFromEntropy,
  buildJoinsplit,
  MerkleTree,
  type Note,
  noteCommitment,
  publicInputsArray,
  randomField,
} from "@shorproof/sdk";
import { prover } from "../prover/client";
import { DEPLOYMENT, KEY_SCOPE } from "../lib/config";

export async function selftest() {
  const acct = accountFromEntropy(crypto.getRandomValues(new Uint8Array(32)), KEY_SCOPE);
  const asset = BigInt("0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E");
  const note = (value: bigint): Note => ({ npk: acct.spend.npk, asset, value, rho: randomField(), policyHash: 0n });
  const a = note(5n * 10n ** 18n);
  const b = note(2n * 10n ** 18n);
  const tree = new MerkleTree();
  tree.insert(123n);
  const pa = tree.insert(noteCommitment(a));
  const pb = tree.insert(noteCommitment(b));
  const built = buildJoinsplit({
    keys: acct.spend,
    tree,
    asset,
    inputs: [
      { note: a, position: pa },
      { note: b, position: pb },
    ],
    outputs: [note(4n * 10n ** 18n), note(2n * 10n ** 18n)],
    publicOut: 10n ** 18n,
    fee: 0n,
    ext: {
      chainId: 46630n,
      pool: DEPLOYMENT.pool,
      recipient: "0x000000000000000000000000000000000000bEEF",
      relayer: "0x0000000000000000000000000000000000000000",
      deadline: 2n ** 40n,
      encryptedOutputs: [new Uint8Array([1]), new Uint8Array([2])],
    },
  });
  const t0 = performance.now();
  const warm = await prover.warm();
  const p = await prover.prove("joinsplit", built.inputs);
  const expected = publicInputsArray(built.public);
  return {
    crossOriginIsolated,
    warm,
    witnessMs: p.witnessMs,
    proveMs: p.proveMs,
    totalMs: Math.round(performance.now() - t0),
    proofBytes: p.proof.length,
    publicInputsMatch: p.publicInputs.length === expected.length && p.publicInputs.every((x, i) => x === expected[i]),
  };
}
