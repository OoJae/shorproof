#!/usr/bin/env -S npx tsx
/**
 * pqauth: keys and one-time signatures for PQAuthorizer (docs/PQAUTH.md).
 *
 *   pqauth keygen --dir <dir> [--height 10]
 *       new random seed → <dir>/secret.json (mode 600), <dir>/public.json, <dir>/state.json
 *   pqauth sign --dir <dir> --authorizer <addr> --chain-id <n> --target <addr> --data <hex>
 *               [--value <wei>] [--hours 24] [--rpc <url>] [--skip <n>]
 *       signs ONE action with the next unused key and prints the `execute` calldata (JSON)
 *   pqauth status --dir <dir> [--authorizer <addr> --rpc <url>]
 *
 * Never sends a transaction: any account (or a relayer) can submit the printed calldata.
 *
 * The state file is what keeps a key index from signing twice. It is advanced and saved BEFORE a
 * signature is printed, and with --rpc the on-chain nextIndex is honoured too. Keep state.json
 * with secret.json; restoring the seed without it needs --skip past every index ever handed out.
 */
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createPublicClient, encodeFunctionData, type Hex, hexToBytes, http, isAddress, isHex, parseAbi } from "viem";
import {
  authPath,
  buildTree,
  leaf,
  leafFromSignature,
  messageDigest,
  type PublicTree,
  pubSeedOf,
  randomSeed,
  rootFrom,
  seedHex,
  signDigest,
} from "./index";

const ABI = parseAbi([
  "function execute(address target, uint256 value, bytes data, uint64 index, uint64 deadline, bytes32[67] sig, bytes32[] path) returns (bytes)",
  "function root() view returns (bytes32)",
  "function nextIndex() view returns (uint64)",
  "function height() view returns (uint8)",
]);

interface State {
  root: Hex;
  next: number;
}

const out = (s: string) => process.stderr.write(`${s}\n`);
const files = (dir: string) => ({ secret: join(dir, "secret.json"), pub: join(dir, "public.json"), state: join(dir, "state.json") });

function readPrivate(path: string): string {
  if ((statSync(path).mode & 0o077) !== 0) throw new Error(`${path} must not be readable by other users (chmod 600)`);
  return readFileSync(path, "utf8");
}

function atomicWrite(path: string, text: string, mode: number) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text, { mode });
  renameSync(tmp, path);
}

function keygen(dir: string, height: number) {
  const f = files(dir);
  if (existsSync(f.secret)) throw new Error(`${f.secret} exists; not overwriting a key`);
  const seed = randomSeed();
  out(`building ${2 ** height} one-time keys (height ${height})…`);
  const tree = buildTree(seed, height);
  writeFileSync(f.secret, `${JSON.stringify({ seed: seedHex(seed) })}\n`, { mode: 0o600, flag: "wx" });
  seed.fill(0);
  writeFileSync(f.pub, `${JSON.stringify(tree, null, 2)}\n`);
  atomicWrite(f.state, `${JSON.stringify({ root: tree.root, next: 0 } satisfies State)}\n`, 0o600);
  out(`root     ${tree.root}\npubSeed  ${tree.pubSeed}\nheight   ${tree.height}  (${2 ** tree.height} signatures)`);
  out(`deploy:  new PQAuthorizer(${tree.root}, ${tree.pubSeed}, ${tree.height})`);
  out(`${f.secret} is the key: keep it offline and backed up together with ${f.state}.`);
}

async function onChain(rpc: string | undefined, authorizer: Hex) {
  if (!rpc) return null;
  const c = createPublicClient({ transport: http(rpc) });
  const [root, nextIndex, height, chainId] = await Promise.all([
    c.readContract({ address: authorizer, abi: ABI, functionName: "root" }),
    c.readContract({ address: authorizer, abi: ABI, functionName: "nextIndex" }),
    c.readContract({ address: authorizer, abi: ABI, functionName: "height" }),
    c.getChainId(),
  ]);
  return { root, nextIndex: Number(nextIndex), height, chainId };
}

async function sign(v: Record<string, string | undefined>) {
  const f = files(need(v, "dir"));
  const authorizer = addr(need(v, "authorizer"), "--authorizer");
  const target = addr(need(v, "target"), "--target");
  const data = need(v, "data") as Hex;
  if (!isHex(data)) throw new Error("--data must be 0x-hex calldata");
  const chainId = BigInt(need(v, "chain-id"));
  const value = BigInt(v.value ?? "0");
  const hours = Number(v.hours ?? 24);
  if (!(hours > 0 && hours <= 24 * 30)) throw new Error("--hours must be within 30 days");
  const skip = Number(v.skip ?? 0);
  if (!Number.isInteger(skip) || skip < 0) throw new Error("--skip must be a non-negative integer");

  const tree = JSON.parse(readFileSync(f.pub, "utf8")) as PublicTree;
  const seed = hexToBytes((JSON.parse(readPrivate(f.secret)) as { seed: Hex }).seed);
  if (pubSeedOf(seed) !== tree.pubSeed) throw new Error("secret.json and public.json are from different keys");
  const state = JSON.parse(readPrivate(f.state)) as State;
  if (state.root !== tree.root) throw new Error("state.json is for another tree");

  const chain = await onChain(v.rpc, authorizer);
  if (chain) {
    if (BigInt(chain.chainId) !== chainId) throw new Error(`the RPC is chain ${chain.chainId}, not ${chainId}`);
    if (chain.root !== tree.root || chain.height !== tree.height) throw new Error("the authorizer's current tree is not this key's");
  } else {
    out("warning: no --rpc, so the on-chain nextIndex wasn't checked");
  }
  const index = Math.max(state.next, chain?.nextIndex ?? 0) + skip;
  if (index >= 2 ** tree.height) throw new Error("this tree is used up: rotate to a new one (rotateKeys) with its last keys");
  if (leaf(seed, tree.pubSeed, index) !== tree.leaves[index]) throw new Error(`public.json doesn't match the seed at index ${index}`);

  // Burn the index before anything leaves this process.
  atomicWrite(f.state, `${JSON.stringify({ root: tree.root, next: index + 1 } satisfies State)}\n`, 0o600);

  const deadline = BigInt(Math.floor(Date.now() / 1000) + Math.round(hours * 3600));
  const action = { chainId, authorizer, root: tree.root, index: BigInt(index), deadline, target, value, data };
  const digest = messageDigest(action);
  const sig = signDigest(seed, index, digest);
  seed.fill(0);
  const path = authPath(tree, index);
  if (rootFrom(tree.pubSeed, leafFromSignature(tree.pubSeed, index, digest, sig), index, path) !== tree.root) {
    throw new Error("self-check failed: the signature doesn't verify (nothing printed; the index is burned)");
  }
  const calldata = encodeFunctionData({
    abi: ABI,
    functionName: "execute",
    args: [target, value, data, BigInt(index), deadline, sig as never, path],
  });
  const left = 2 ** tree.height - index - 1;
  out(`signed with key ${index} (${left} left${left < 16 ? ": rotate soon" : ""}); valid until ${new Date(Number(deadline) * 1000).toISOString()}`);
  process.stdout.write(`${JSON.stringify({ to: authorizer, data: calldata, index, deadline: deadline.toString(), digest }, null, 2)}\n`);
}

async function status(v: Record<string, string | undefined>) {
  const f = files(need(v, "dir"));
  const tree = JSON.parse(readFileSync(f.pub, "utf8")) as PublicTree;
  const state = JSON.parse(readPrivate(f.state)) as State;
  out(`root ${tree.root}, height ${tree.height}: next local index ${state.next}, ${2 ** tree.height - state.next} keys left`);
  if (v.authorizer && v.rpc) {
    const c = await onChain(v.rpc, addr(v.authorizer, "--authorizer"));
    out(`on-chain: root ${c!.root === tree.root ? "matches" : `DIFFERS (${c!.root})`}, nextIndex ${c!.nextIndex}`);
  }
}

function need(v: Record<string, string | undefined>, k: string): string {
  const x = v[k];
  if (!x) throw new Error(`missing --${k}`);
  return x;
}
function addr(x: string, what: string): Hex {
  if (!isAddress(x)) throw new Error(`${what} is not an address`);
  return x.toLowerCase() as Hex;
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(
      ["dir", "height", "authorizer", "chain-id", "target", "data", "value", "hours", "rpc", "skip"].map((k) => [k, { type: "string" as const }]),
    ),
  });
  const v = values as Record<string, string | undefined>;
  switch (positionals[0]) {
    case "keygen":
      return keygen(need(v, "dir"), Number(v.height ?? 10));
    case "sign":
      return sign(v);
    case "status":
      return status(v);
    default:
      throw new Error("usage: pqauth keygen|sign|status (see the header of src/cli.ts)");
  }
}

main().catch((e) => {
  out(`pqauth: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
