/**
 * Robinhood Chain TESTNET end-to-end: shield a real test stock (TSLA by default) privately, then spend it with real
 * ZK proofs generated on this machine.
 *
 *   1. shield 1 token (only the partial note is public; the opening is sealed to us with X-Wing)
 *   2. rebuild the note tree from Pool events and trial-decrypt to find our notes
 *   3. joinsplit #1: unshield 0.4, keep 0.6 as a private change note (sealed with X-Wing)
 *   4. rescan, find the change note, joinsplit #2: unshield the remaining 0.6
 *
 *   pnpm --filter @shorproof/sdk e2e:testnet
 *   E2E_TOKEN=<stock address> E2E_RELAYER_URL=https://relay.shorproof.dev pnpm --filter @shorproof/sdk e2e:testnet
 *
 * Needs .env (TESTNET_DEPLOYER_PRIVATE_KEY) and contracts/broadcast/DeployPool.s.sol/46630.
 * Note keys for this run are kept in keystore/ (git-ignored). Testnet only.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Abi, type Address, createPublicClient, createWalletClient, erc20Abi, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { robinhoodTestnet } from "@shorproof/chain";
import {
  MerkleTree,
  type Note,
  assetField,
  buildJoinsplit,
  bytesToHex,
  completeCommitment,
  deriveKeys,
  hexToBytes,
  kemKeyPairFromSeed,
  noteCommitment,
  nullifier,
  openNote,
  partialCommitment,
  randomField,
  sealNote,
  type Hex,
  type RelayTransaction,
  getRelayerInfo,
  minFeeFor,
  relay,
} from "../src";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const CIRCUITS = join(ROOT, "circuits");
const TSLA: Address = "0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E";
// Any stock the pool has enabled works; E2E_TOKEN overrides the default (TSLA).
const TOKEN = (process.env.E2E_TOKEN ?? TSLA) as Address;
const E18 = 10n ** 18n;
const LOG_CHUNK = 25_000n;

// ------------------------------------------------------------------ setup

function loadEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(join(ROOT, ".env"), "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) out[m[1]!] = m[2]!.trim();
  }
  return out;
}

const env = loadEnv();
const account = privateKeyToAccount(env.TESTNET_DEPLOYER_PRIVATE_KEY as Hex);
const transport = http(env.ROBINHOOD_TESTNET_RPC_URL || robinhoodTestnet.rpcUrls.default.http[0]);
const pub = createPublicClient({ chain: robinhoodTestnet, transport });
const wallet = createWalletClient({ account, chain: robinhoodTestnet, transport });

const deployment = JSON.parse(
  readFileSync(join(ROOT, "contracts/broadcast/DeployPool.s.sol/46630/run-latest.json"), "utf8"),
);
const poolTx = deployment.transactions.find((t: { contractName: string }) => t.contractName === "Pool");
const POOL = poolTx.contractAddress as Address;
const poolReceipt = deployment.receipts.find((r: { transactionHash: string }) => r.transactionHash === poolTx.hash);
const DEPLOY_BLOCK = BigInt(poolReceipt.blockNumber);
const abi = JSON.parse(readFileSync(join(ROOT, "contracts/out/Pool.sol/Pool.json"), "utf8")).abi as Abi;

// Note keys (spend key + X-Wing seed) for this testnet wallet, persisted so notes stay recoverable.
const KEYFILE = join(ROOT, "keystore/testnet-e2e-note-keys.json");
function loadNoteKeys() {
  if (!existsSync(KEYFILE)) {
    mkdirSync(dirname(KEYFILE), { recursive: true });
    const seed = crypto.getRandomValues(new Uint8Array(32));
    writeFileSync(KEYFILE, JSON.stringify({ sk: `0x${randomField().toString(16)}`, kemSeed: bytesToHex(seed) }), {
      mode: 0o600,
    });
  }
  const k = JSON.parse(readFileSync(KEYFILE, "utf8"));
  return { spend: deriveKeys(BigInt(k.sk)), kem: kemKeyPairFromSeed(hexToBytes(k.kemSeed)) };
}
const { spend, kem } = loadNoteKeys();
const asset = assetField(TOKEN);
const SYMBOL = await pub.readContract({ address: TOKEN, abi: erc20Abi, functionName: "symbol" });

const word = (x: bigint) => hexToBytes(x.toString(16).padStart(64, "0"));
const fmt = (raw: bigint) => `${Number(raw) / 1e18} ${SYMBOL}`;
const explorer = (h: string) => `${robinhoodTestnet.blockExplorers!.default.url}/tx/${h}`;

/** Note opening sealed with X-Wing: rho | value | asset | policy_hash (128 bytes plaintext). */
function seal(n: Note, cm: bigint): Uint8Array {
  const pt = new Uint8Array(128);
  pt.set(word(n.rho), 0);
  pt.set(word(n.value), 32);
  pt.set(word(n.asset), 64);
  pt.set(word(n.policyHash), 96);
  return sealNote(kem.publicKey, pt, word(cm));
}

function unseal(ct: Uint8Array, cm: bigint): Note | null {
  const pt = openNote(kem.secretKey, ct, word(cm));
  if (!pt || pt.length !== 128) return null;
  const big = (o: number) => BigInt(bytesToHex(pt.subarray(o, o + 32)));
  const n: Note = { npk: spend.npk, rho: big(0), value: big(32), asset: big(64), policyHash: big(96) };
  return noteCommitment(n) === cm ? n : null; // the opening must match the on-chain commitment
}

// ------------------------------------------------------------------ chain sync + scan

interface Owned {
  note: Note;
  position: number;
  cm: bigint;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Public RPCs are load-balanced: wait until the node has `minBlock`, then read everything at one block. */
async function syncAndScan(minBlock = 0n): Promise<{ tree: MerkleTree; owned: Owned[] }> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await syncAndScanOnce(minBlock);
    } catch (e) {
      if (attempt >= 6) throw e;
      await sleep(2000);
    }
  }
}

async function syncAndScanOnce(minBlock: bigint): Promise<{ tree: MerkleTree; owned: Owned[] }> {
  const latest = await pub.getBlockNumber();
  if (latest < minBlock) throw new Error(`rpc behind: ${latest} < ${minBlock}`);
  type Ev = { block: bigint; logIndex: number; leaves: { cm: bigint; ct: Uint8Array }[]; first: number };
  const events: Ev[] = [];
  for (let from = DEPLOY_BLOCK; from <= latest; from += LOG_CHUNK) {
    const to = from + LOG_CHUNK - 1n > latest ? latest : from + LOG_CHUNK - 1n;
    const [shielded, transacted] = await Promise.all([
      pub.getContractEvents({ address: POOL, abi, eventName: "Shielded", fromBlock: from, toBlock: to }),
      pub.getContractEvents({ address: POOL, abi, eventName: "Transacted", fromBlock: from, toBlock: to }),
    ]);
    for (const l of shielded) {
      const a = l.args as { leafIndex: bigint; commitment: bigint; encryptedNote: Hex };
      events.push({
        block: l.blockNumber!,
        logIndex: l.logIndex!,
        first: Number(a.leafIndex),
        leaves: [{ cm: a.commitment, ct: hexToBytes(a.encryptedNote) }],
      });
    }
    for (const l of transacted) {
      const a = l.args as { firstLeafIndex: bigint; commitments: readonly bigint[]; encryptedOutputs: readonly Hex[] };
      events.push({
        block: l.blockNumber!,
        logIndex: l.logIndex!,
        first: Number(a.firstLeafIndex),
        leaves: a.commitments.map((cm, i) => ({ cm, ct: hexToBytes(a.encryptedOutputs[i]!) })),
      });
    }
  }
  events.sort((x, y) => (x.block === y.block ? x.logIndex - y.logIndex : x.block < y.block ? -1 : 1));

  const tree = new MerkleTree();
  const owned: Owned[] = [];
  for (const ev of events) {
    for (const { cm, ct } of ev.leaves) {
      const position = tree.insert(cm);
      const note = unseal(ct, cm);
      if (note) owned.push({ note, position, cm });
    }
    if (tree.size !== ev.first + ev.leaves.length) throw new Error("event gap: tree out of sync");
  }
  const onchainRoot = (await pub.readContract({ address: POOL, abi, functionName: "currentRoot", blockNumber: latest })) as bigint;
  if (tree.root() !== onchainRoot) throw new Error(`local root != on-chain root at block ${latest}`);

  const unspent: Owned[] = [];
  for (const o of owned) {
    const nf = nullifier(spend.nk, o.cm, o.position);
    const spent = (await pub.readContract({ address: POOL, abi, functionName: "nullifierSpent", args: [nf], blockNumber: latest })) as boolean;
    if (!spent && o.note.value > 0n) unspent.push(o);
  }
  return { tree, owned: unspent };
}

// ------------------------------------------------------------------ proving

function prove(proverToml: string): { proof: Hex; ms: number } {
  writeFileSync(join(CIRCUITS, "joinsplit/Prover_e2e.toml"), proverToml, { mode: 0o600 });
  const t0 = Date.now();
  execFileSync(join(process.env.HOME!, ".nargo/bin/nargo"), ["execute", "--package", "joinsplit", "-p", "Prover_e2e", "e2e"], {
    cwd: CIRCUITS,
    stdio: "pipe",
  });
  const out = join(CIRCUITS, "target/e2e");
  mkdirSync(out, { recursive: true });
  execFileSync(
    "pnpm",
    ["exec", "bb", "prove", "-b", "target/joinsplit.json", "-w", "target/e2e.gz", "-k", "target/joinsplit/vk", "-o", out, "-t", "evm"],
    { cwd: CIRCUITS, stdio: "pipe" },
  );
  return { proof: bytesToHex(readFileSync(join(out, "proof"))), ms: Date.now() - t0 };
}

async function send(functionName: string, args: unknown[]) {
  const hash = await wallet.writeContract({ address: POOL, abi, functionName, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted: ${hash}`);
  return r;
}

interface SpendOptions {
  /** Where unshielded tokens go. Default: the deposit wallet (linkable!). */
  recipient?: Hex;
  /** Submit through a relayer so the deposit wallet never appears in the spending tx. */
  relayerUrl?: string;
}

/** Spend `input`: unshield `unshield` to the recipient, keep the rest (minus any relayer fee) as a private change note. */
async function joinsplitUnshield(input: Owned, unshield: bigint, tree: MerkleTree, opts: SpendOptions = {}) {
  const recipient = opts.recipient ?? account.address;
  let relayer: Hex = "0x0000000000000000000000000000000000000000";
  let fee = 0n;
  if (opts.relayerUrl) {
    const info = await getRelayerInfo(opts.relayerUrl);
    if (info.pool.toLowerCase() !== POOL.toLowerCase()) throw new Error("relayer serves a different pool");
    relayer = info.relayer;
    fee = minFeeFor(info, TOKEN);
  }
  if (unshield + fee > input.note.value) throw new Error("note too small for amount + relayer fee");
  const change: Note = { npk: spend.npk, asset, value: input.note.value - unshield - fee, rho: randomField(), policyHash: 0n };
  const dummyOut: Note = { npk: spend.npk, asset, value: 0n, rho: randomField(), policyHash: 0n };
  const padding: Note = { npk: spend.npk, asset, value: 0n, rho: randomField(), policyHash: 0n };
  const cts: [Uint8Array, Uint8Array] = [seal(change, noteCommitment(change)), seal(dummyOut, noteCommitment(dummyOut))];
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);

  const { public: p, proverToml } = buildJoinsplit({
    keys: spend,
    tree,
    asset,
    inputs: [input, { note: padding, position: 0 }],
    outputs: [change, dummyOut],
    publicOut: unshield,
    fee,
    ext: { chainId: BigInt(robinhoodTestnet.id), pool: POOL, recipient, relayer, deadline, encryptedOutputs: cts },
  });
  const onchainExt = (await pub.readContract({
    address: POOL,
    abi,
    functionName: "extHash",
    args: [recipient, relayer, deadline, cts.map(bytesToHex)],
  })) as bigint;
  if (onchainExt !== p.extHash) throw new Error("ext_hash mismatch between SDK and Pool");

  const { proof, ms } = prove(proverToml);
  const tx: RelayTransaction = {
    proof,
    root: p.root,
    nullifiers: p.nullifiers,
    commitments: p.commitments,
    token: TOKEN,
    publicOut: p.publicOut,
    fee,
    recipient,
    relayer,
    deadline,
    encryptedOutputs: [bytesToHex(cts[0]), bytesToHex(cts[1])],
  };
  const bal = (who: Hex) => pub.readContract({ address: TOKEN, abi: erc20Abi, functionName: "balanceOf", args: [who] });
  const before = await bal(recipient);
  let r;
  if (opts.relayerUrl) {
    const res = await relay(opts.relayerUrl, tx);
    r = await pub.waitForTransactionReceipt({ hash: res.txHash });
    if (r.status !== "success") throw new Error(`relayed transact reverted: ${res.txHash}`);
    if (r.from.toLowerCase() !== relayer.toLowerCase()) throw new Error("spending tx was not sent by the relayer");
  } else {
    r = await send("transact", [tx]);
  }
  const after = await bal(recipient);
  if (after - before !== unshield) throw new Error("unshielded amount mismatch");
  return { r, ms, change, fee };
}

// ------------------------------------------------------------------ run

async function main() {
  console.log(`pool ${POOL} (deployed at block ${DEPLOY_BLOCK}) | wallet ${account.address}`);

  // 1. shield 1 token
  const amount = 1n * E18;
  const rho = randomField();
  const partial = partialCommitment(spend.npk, rho, 0n);
  const cm = completeCommitment(partial, asset, amount);
  const note: Note = { npk: spend.npk, asset, value: amount, rho, policyHash: 0n };
  const sealed = seal(note, cm);
  const allowance = await pub.readContract({ address: TOKEN, abi: erc20Abi, functionName: "allowance", args: [account.address, POOL] });
  if (allowance < amount) {
    const h = await wallet.writeContract({ address: TOKEN, abi: erc20Abi, functionName: "approve", args: [POOL, amount] });
    await pub.waitForTransactionReceipt({ hash: h });
  }
  const sr = await send("shield", [TOKEN, amount, partial, bytesToHex(sealed)]);
  console.log(`1. shield ${fmt(amount)}: ${explorer(sr.transactionHash)} (gas ${sr.gasUsed}, ciphertext ${sealed.length} B)`);

  // 2. sync + scan
  let { tree, owned } = await syncAndScan(sr.blockNumber);
  const mine = owned.find((o) => o.cm === cm);
  if (!mine) throw new Error("shielded note not found by trial decryption");
  console.log(`2. scanned ${tree.size} leaves, found our note at position ${mine.position}; local root == on-chain root`);

  // 3. unshield 0.4, keep the rest private. With E2E_RELAYER_URL: via the relayer, to a brand-new address.
  const relayerUrl = process.env.E2E_RELAYER_URL;
  const fresh = privateKeyToAccount(generatePrivateKey()).address;
  const viaRelayer: SpendOptions = relayerUrl ? { relayerUrl, recipient: fresh } : {};
  const j1 = await joinsplitUnshield(mine, (4n * E18) / 10n, tree, viaRelayer);
  console.log(
    `3. joinsplit #1 (unshield 0.4${relayerUrl ? ` to fresh address ${fresh} via relayer, fee ${fmt(j1.fee)}` : ""}): ${explorer(j1.r.transactionHash)} (sender ${j1.r.from}, gas ${j1.r.gasUsed}, prove ${j1.ms} ms)`,
  );

  // 4. rescan, spend the change note
  ({ tree, owned } = await syncAndScan(j1.r.blockNumber));
  const change = owned.find((o) => o.cm === noteCommitment(j1.change));
  if (!change) throw new Error("change note not found by trial decryption");
  const j2 = await joinsplitUnshield(change, change.note.value - j1.fee, tree, relayerUrl ? { relayerUrl, recipient: fresh } : {});
  console.log(`4. joinsplit #2 (spend the private change note, unshield ${fmt(change.note.value)}): ${explorer(j2.r.transactionHash)} (sender ${j2.r.from}, gas ${j2.r.gasUsed}, prove ${j2.ms} ms)`);

  // 5. sweep: unshield any other notes of ours still in the pool (e.g. from an earlier interrupted run)
  ({ tree, owned } = await syncAndScan(j2.r.blockNumber));
  for (const o of owned) {
    const s = await joinsplitUnshield(o, o.note.value, tree);
    console.log(`5. sweep: unshielded leftover private note ${fmt(o.note.value)} at position ${o.position}: ${explorer(s.r.transactionHash)}`);
    ({ tree } = await syncAndScan(s.r.blockNumber));
  }

  const left = await pub.readContract({ address: TOKEN, abi: erc20Abi, functionName: "balanceOf", args: [POOL] });
  console.log(`done: pool ${SYMBOL} balance ${fmt(left)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
