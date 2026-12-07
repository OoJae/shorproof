/**
 * Cross-language vectors: vectors/pqauth.json, checked by contracts/test/PQAuthorizer.t.sol.
 * A fixed TEST seed (never use it for anything real), a height-3 tree, and one signed action.
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeFunctionData, parseAbi, toHex } from "viem";
import { authPath, buildTree, leafFromSignature, messageDigest, signDigest } from "../src/index";

const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const tree = buildTree(seed, 3);
const index = 5;
const action = {
  chainId: 31337n,
  authorizer: "0x000000000000000000000000000000000000ca11" as const,
  root: tree.root,
  index: BigInt(index),
  deadline: 2_000_000_000n,
  target: "0x000000000000000000000000000000000000beef" as const,
  value: 0n,
  data: encodeFunctionData({ abi: parseAbi(["function ping(uint256)"]), functionName: "ping", args: [42n] }),
};
const digest = messageDigest(action);
const sig = signDigest(seed, index, digest);
const out = {
  note: "TEST VECTORS ONLY: the seed is public.",
  seed: toHex(seed),
  height: tree.height,
  pubSeed: tree.pubSeed,
  root: tree.root,
  leaves: tree.leaves,
  action: { ...action, chainId: Number(action.chainId), index, deadline: Number(action.deadline), value: "0" },
  digest,
  leaf: leafFromSignature(tree.pubSeed, index, digest, sig),
  sig,
  path: authPath(tree, index),
};
const file = join(dirname(fileURLToPath(import.meta.url)), "../../../vectors/pqauth.json");
writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
console.log(`wrote ${file}`);
