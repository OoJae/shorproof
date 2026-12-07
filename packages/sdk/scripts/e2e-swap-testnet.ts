/**
 * Robinhood Chain TESTNET end-to-end for Pool v2: private swaps and an agent sub-account, with
 * real proofs made on this machine and every spend sent through the relayer.
 *
 *   1. shield 0.2 AMD to the owner (the only tx the deposit wallet sends)
 *   2. owner swap: 0.05 AMD -> AMZN, minimum from a fresh quote with 1% slippage
 *   3. fund agent 0 with 0.05 AMD under a policy (AMD/AMZN on this route, <= 0.02 per swap,
 *      fee <= 0.002, 3 swaps a day, 7 days)
 *   4. agent swap: 0.02 AMD -> AMZN, proved with the agent's key and the policy only
 *   5. owner revokes: moves the agent's AMD change back to a plain owner note
 * After each step the wallets re-sync from Pool events and must find the new notes themselves.
 *
 *   E2E_RELAYER_URL=https://relay.shorproof.dev pnpm --filter @shorproof/sdk e2e:swap
 *
 * Needs .env (TESTNET_DEPLOYER_PRIVATE_KEY), deployments/testnet-pool-v2.json, the swap and
 * joinsplit circuits built (circuits/scripts/build-verifier.sh), and a relayer serving the pool.
 * The phrase entropy for this run is kept in keystore/ (git-ignored). Testnet only.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, decodeEventLog, erc20Abi, http, type TransactionReceipt } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { robinhoodTestnet } from "@shorproof/chain";
import {
  type Account,
  type AgentPolicy,
  type ChainCursor,
  type Hex,
  type KeyScope,
  type Note,
  NoteScanner,
  type OwnedNote,
  accountFromEntropy,
  agentAccountFromEntropy,
  assetField,
  buildJoinsplit,
  buildSwap,
  bytesToHex,
  completeCommitment,
  epochTicket,
  getRelayerInfo,
  hexToBytes,
  minFeeFor,
  minOutForSlippage,
  noteCommitment,
  paramsHash,
  partialCommitment,
  policyHash,
  poolAbi,
  quoteExactIn,
  randomField,
  relay,
  relaySwap,
  routeField,
  sealOpening,
  syncFromChain,
} from "../src";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const CIRCUITS = join(ROOT, "circuits");
const E18 = 10n ** 18n;
const AMD: Hex = "0x71178bac73cbeb415514eb542a8995b82669778d";
const AMZN: Hex = "0x5884ad2f920c162cfbbacc88c9c51aa75ec09e02";
const ZERO: Hex = "0x0000000000000000000000000000000000000000";

// ------------------------------------------------------------------ setup

function loadEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(join(ROOT, ".env"), "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) out[m[1]!] = m[2]!.trim();
  }
  return out;
}

interface Deployment {
  chainId: number;
  pool: Hex;
  deployBlock: number;
  quoter: Hex;
  routes: Record<string, Hex>;
}
// E2E_DEPLOYMENT and E2E_RPC_URL let the same run rehearse against a local fork first.
const D = JSON.parse(readFileSync(process.env.E2E_DEPLOYMENT ?? join(ROOT, "deployments/testnet-pool-v2.json"), "utf8")) as Deployment;
const POOL = D.pool.toLowerCase() as Hex;
const ROUTE = D.routes["AMZN/AMD"]!;
const RELAYER_URL = process.env.E2E_RELAYER_URL;
if (!RELAYER_URL) throw new Error("set E2E_RELAYER_URL (every spend goes through a relayer)");

const env = loadEnv();
const depositor = privateKeyToAccount(env.TESTNET_DEPLOYER_PRIVATE_KEY as Hex);
const transport = http(process.env.E2E_RPC_URL || env.ROBINHOOD_TESTNET_RPC_URL || robinhoodTestnet.rpcUrls.default.http[0]);
const pub = createPublicClient({ chain: robinhoodTestnet, transport });
const wallet = createWalletClient({ account: depositor, chain: robinhoodTestnet, transport });
if ((await pub.getChainId()) !== 46630) throw new Error("testnet only");

// One phrase's entropy → the owner's keys for this pool and agent 0's keys.
const KEYFILE = join(ROOT, "keystore/testnet-e2e-v2-entropy.json");
if (!existsSync(KEYFILE)) {
  mkdirSync(dirname(KEYFILE), { recursive: true });
  writeFileSync(KEYFILE, JSON.stringify({ entropy: bytesToHex(crypto.getRandomValues(new Uint8Array(32))) }), { mode: 0o600 });
}
const entropy = hexToBytes(JSON.parse(readFileSync(KEYFILE, "utf8")).entropy);
const scope: KeyScope = { network: "testnet", pool: POOL };
const owner = accountFromEntropy(entropy, scope);
const agent = agentAccountFromEntropy(entropy, scope, 0);

const explorer = (h: string) => `${robinhoodTestnet.blockExplorers!.default.url}/tx/${h}`;
const fmt = (raw: bigint, sym: string) => `${Number(raw) / 1e18} ${sym}`;
const nowSec = () => Math.floor(Date.now() / 1000);
const epochNow = () => Math.floor(nowSec() / 86_400);

// ------------------------------------------------------------------ wallets (sync from Pool events)

class Wallet {
  scanner: NoteScanner;
  spent = new Set<bigint>();
  cursor: ChainCursor | null = null;
  constructor(readonly acct: Account) {
    this.scanner = this.fresh();
  }
  private fresh() {
    return new NoteScanner({ npk: this.acct.spend.npk, nk: this.acct.spend.nk, kemSecretKey: this.acct.kem.secretKey });
  }
  async sync(minBlock: bigint) {
    for (let attempt = 1; ; attempt++) {
      try {
        this.cursor = await syncFromChain(pub, POOL, this.cursor ?? { deployBlock: BigInt(D.deployBlock) }, this.scanner, this.spent, { minBlock });
        return;
      } catch (e) {
        if (attempt >= 6) throw e;
        this.scanner = this.fresh();
        this.spent = new Set();
        this.cursor = null;
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
  }
  unspent(asset: Hex): OwnedNote[] {
    return this.scanner.unspent(this.spent).filter((o) => o.note.asset === assetField(asset));
  }
}
const ownerW = new Wallet(owner);
const agentW = new Wallet(agent); // the owner derives the agent's keys, so it can watch and revoke

// ------------------------------------------------------------------ proving

function prove(circuit: "swap" | "joinsplit", proverToml: string): { proof: Hex; ms: number } {
  writeFileSync(join(CIRCUITS, circuit, "Prover_e2e.toml"), proverToml, { mode: 0o600 });
  const t0 = Date.now();
  execFileSync(join(process.env.HOME!, ".nargo/bin/nargo"), ["execute", "--package", circuit, "-p", "Prover_e2e", `e2e-${circuit}`], {
    cwd: CIRCUITS,
    stdio: "pipe",
  });
  const out = join(CIRCUITS, `target/e2e-${circuit}`);
  mkdirSync(out, { recursive: true });
  execFileSync(
    "pnpm",
    ["exec", "bb", "prove", "-b", `target/${circuit}.json`, "-w", `target/e2e-${circuit}.gz`, "-k", `target/${circuit}/vk`, "-o", out, "-t", "evm"],
    { cwd: CIRCUITS, stdio: "pipe" },
  );
  return { proof: bytesToHex(readFileSync(join(out, "proof"))), ms: Date.now() - t0 };
}

async function receipt(hash: Hex, who: string): Promise<TransactionReceipt> {
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${who} reverted: ${explorer(hash)}`);
  return r;
}

function swappedOut(r: TransactionReceipt): bigint {
  for (const l of r.logs) {
    if (l.address.toLowerCase() !== POOL) continue;
    try {
      const ev = decodeEventLog({ abi: poolAbi, data: l.data, topics: l.topics });
      if (ev.eventName === "Swapped") return ev.args.swap.amountOut;
    } catch {
      /* not a Pool event we decode */
    }
  }
  throw new Error("no Swapped event");
}

// ------------------------------------------------------------------ steps

const relayerInfo = await getRelayerInfo(RELAYER_URL);
const served = (relayerInfo.pools ?? [relayerInfo.pool]).map((p) => p.toLowerCase());
if (!served.includes(POOL)) throw new Error(`relayer doesn't serve ${POOL}`);
const RELAYER = relayerInfo.relayer.toLowerCase() as Hex;

async function swapVia(w: Wallet, input: OwnedNote, amountIn: bigint, ticketK: bigint, agentCtx?: { ownerNpk: bigint; policy: AgentPolicy }) {
  const fee = minFeeFor(relayerInfo, AMD);
  const quoted = await quoteExactIn(pub, D.quoter, ROUTE, AMD, amountIn);
  const minAmountOut = minOutForSlippage(quoted, 100);
  const deadline = BigInt(nowSec() + 1800);
  const padding: Note = { npk: w.acct.spend.npk, asset: input.note.asset, value: 0n, rho: randomField(), policyHash: input.note.policyHash };
  const { public: p, proverToml } = buildSwap({
    keys: w.acct.spend,
    tree: w.scanner.tree,
    assetIn: assetField(AMD),
    assetOut: assetField(AMZN),
    inputs: [input, { note: padding, position: 0 }],
    amountIn,
    minAmountOut,
    fee,
    route: hexToBytes(ROUTE),
    epoch: epochNow(),
    ticketK,
    agent: agentCtx,
    ext: { chainId: 46630n, pool: POOL, relayer: RELAYER, deadline },
  });
  const onchainExt = await pub.readContract({ address: POOL, abi: poolAbi, functionName: "swapExtHash", args: [RELAYER, deadline] });
  if (onchainExt !== p.extHash) throw new Error("swap ext_hash mismatch between SDK and Pool");
  const { proof, ms } = prove("swap", proverToml);
  const res = await relaySwap(
    RELAYER_URL!,
    {
      proof,
      root: p.root,
      nullifiers: p.nullifiers,
      changeCommitment: p.changeCommitment,
      changeHint: p.changeHint,
      outPartial: p.outPartial,
      tokenIn: AMD,
      tokenOut: AMZN,
      amountIn,
      minAmountOut,
      fee,
      route: ROUTE,
      epoch: p.epoch,
      ticket: p.ticket,
      relayer: RELAYER,
      deadline,
    },
    POOL,
  );
  const r = await receipt(res.txHash, "swap");
  if (r.from.toLowerCase() !== RELAYER) throw new Error("swap was not sent by the relayer");
  return { r, ms, quoted, minAmountOut, amountOut: swappedOut(r), fee };
}

async function joinsplitVia(keys: Account, input: OwnedNote, outputs: [Note, Note], sealTo: [Uint8Array, Uint8Array], revokeAs?: { ownerSk: bigint; paramsHash: bigint }) {
  const fee = minFeeFor(relayerInfo, AMD);
  const cts: [Uint8Array, Uint8Array] = [
    sealOpening(sealTo[0], outputs[0], noteCommitment(outputs[0])),
    sealOpening(sealTo[1], outputs[1], noteCommitment(outputs[1])),
  ];
  const deadline = BigInt(nowSec() + 1800);
  const padding: Note = { npk: keys.spend.npk, asset: input.note.asset, value: 0n, rho: randomField(), policyHash: input.note.policyHash };
  const { public: p, proverToml } = buildJoinsplit({
    keys: keys.spend,
    tree: (keys === agent ? agentW : ownerW).scanner.tree,
    asset: input.note.asset,
    inputs: [input, { note: padding, position: 0 }],
    outputs,
    publicOut: 0n,
    fee,
    ext: { chainId: 46630n, pool: POOL, recipient: ZERO, relayer: RELAYER, deadline, encryptedOutputs: cts },
    owner: revokeAs,
  });
  const { proof, ms } = prove("joinsplit", proverToml);
  const res = await relay(
    RELAYER_URL!,
    {
      proof,
      root: p.root,
      nullifiers: p.nullifiers,
      commitments: p.commitments,
      token: AMD,
      publicOut: 0n,
      fee,
      recipient: ZERO,
      relayer: RELAYER,
      deadline,
      encryptedOutputs: [bytesToHex(cts[0]), bytesToHex(cts[1])],
    },
    POOL,
  );
  const r = await receipt(res.txHash, "joinsplit");
  if (r.from.toLowerCase() !== RELAYER) throw new Error("joinsplit was not sent by the relayer");
  return { r, ms, fee };
}

async function main() {
  console.log(`pool ${POOL} | relayer ${RELAYER} | depositor ${depositor.address}`);

  // 1. shield 0.2 AMD to the owner
  const amount = (2n * E18) / 10n;
  const note: Note = { npk: owner.spend.npk, asset: assetField(AMD), value: amount, rho: randomField(), policyHash: 0n };
  const partial = partialCommitment(note.npk, note.rho, 0n);
  const cm = completeCommitment(partial, note.asset, amount);
  const ct = sealOpening(owner.kem.publicKey, note, cm);
  const allowance = await pub.readContract({ address: AMD, abi: erc20Abi, functionName: "allowance", args: [depositor.address, POOL] });
  if (allowance < amount) await receipt(await wallet.writeContract({ address: AMD, abi: erc20Abi, functionName: "approve", args: [POOL, amount] }), "approve");
  const s1 = await receipt(await wallet.writeContract({ address: POOL, abi: poolAbi, functionName: "shield", args: [AMD, amount, partial, bytesToHex(ct)] }), "shield");
  await ownerW.sync(s1.blockNumber);
  const shielded = ownerW.unspent(AMD).find((o) => o.cm === cm);
  if (!shielded) throw new Error("owner wallet didn't find the shielded note");
  console.log(`1. shield ${fmt(amount, "AMD")}: ${explorer(s1.transactionHash)} (gas ${s1.gasUsed})`);

  // 2. owner swap 0.05 AMD -> AMZN
  const s2 = await swapVia(ownerW, shielded, (5n * E18) / 100n, randomField());
  await ownerW.sync(s2.r.blockNumber);
  const amzn = ownerW.unspent(AMZN);
  const amdChange = ownerW.unspent(AMD);
  if (!amzn.some((o) => o.note.value === s2.amountOut)) throw new Error("owner wallet didn't rebuild the swap output");
  const change2 = amount - (5n * E18) / 100n - s2.fee;
  if (!amdChange.some((o) => o.note.value === change2)) throw new Error("owner wallet didn't rebuild the swap change");
  console.log(
    `2. owner swap 0.05 AMD -> ${fmt(s2.amountOut, "AMZN")} (quoted ${fmt(s2.quoted, "AMZN")}, min ${fmt(s2.minAmountOut, "AMZN")}): ${explorer(s2.r.transactionHash)} (gas ${s2.r.gasUsed}, prove ${s2.ms} ms)`,
  );

  // 3. fund agent 0 under a policy
  const policy: AgentPolicy = {
    assets: [
      { asset: assetField(AMD), maxIn: (2n * E18) / 100n, maxFee: (2n * E18) / 1000n },
      { asset: assetField(AMZN), maxIn: (2n * E18) / 100n, maxFee: (2n * E18) / 1000n },
    ],
    routes: [routeField(hexToBytes(ROUTE))],
    expiryEpoch: epochNow() + 7,
    ticketsPerEpoch: 3,
  };
  const P = policyHash(owner.spend.npk, paramsHash(policy));
  const funding = (5n * E18) / 100n;
  const fundIn = amdChange.find((o) => o.note.value === change2)!;
  const fee3 = minFeeFor(relayerInfo, AMD);
  const agentNote: Note = { npk: agent.spend.npk, asset: assetField(AMD), value: funding, rho: randomField(), policyHash: P };
  const ownerRest: Note = { npk: owner.spend.npk, asset: assetField(AMD), value: fundIn.note.value - funding - fee3, rho: randomField(), policyHash: 0n };
  const s3 = await joinsplitVia(owner, fundIn, [agentNote, ownerRest], [agent.kem.publicKey, owner.kem.publicKey]);
  await agentW.sync(s3.r.blockNumber);
  const agentFunds = agentW.unspent(AMD).find((o) => o.note.policyHash === P && o.note.value === funding);
  if (!agentFunds) throw new Error("agent wallet didn't find its funding note");
  console.log(`3. fund agent 0 with ${fmt(funding, "AMD")} under a policy: ${explorer(s3.r.transactionHash)} (gas ${s3.r.gasUsed}, prove ${s3.ms} ms)`);

  // 4. agent swap 0.02 AMD -> AMZN within the policy; pick an unused ticket for today
  let k = 0n;
  while (agentW.scanner.usedTickets.has(epochTicket(agent.spend.nk, epochNow(), k))) k++;
  if (k >= BigInt(policy.ticketsPerEpoch)) throw new Error("agent has no tickets left today");
  const s4 = await swapVia(agentW, agentFunds, (2n * E18) / 100n, k, { ownerNpk: owner.spend.npk, policy });
  await agentW.sync(s4.r.blockNumber);
  const agentOut = agentW.unspent(AMZN).find((o) => o.note.value === s4.amountOut && o.note.policyHash === P);
  const agentChange = agentW.unspent(AMD).find((o) => o.note.policyHash === P);
  if (!agentOut || !agentChange) throw new Error("agent's swap outputs not rebuilt under the policy");
  console.log(`4. agent swap 0.02 AMD -> ${fmt(s4.amountOut, "AMZN")} (ticket ${k} of ${policy.ticketsPerEpoch}): ${explorer(s4.r.transactionHash)} (gas ${s4.r.gasUsed}, prove ${s4.ms} ms)`);

  // 5. owner revokes: the agent's AMD change -> a plain owner note
  const fee5 = minFeeFor(relayerInfo, AMD);
  const back: Note = { npk: owner.spend.npk, asset: assetField(AMD), value: agentChange.note.value - fee5, rho: randomField(), policyHash: 0n };
  const dummy: Note = { npk: owner.spend.npk, asset: assetField(AMD), value: 0n, rho: randomField(), policyHash: 0n };
  const s5 = await joinsplitVia(agent, agentChange, [back, dummy], [owner.kem.publicKey, owner.kem.publicKey], {
    ownerSk: owner.spend.sk,
    paramsHash: paramsHash(policy),
  });
  await ownerW.sync(s5.r.blockNumber);
  if (!ownerW.unspent(AMD).some((o) => o.cm === noteCommitment(back))) throw new Error("owner didn't receive the revoked note");
  console.log(`5. owner revokes the agent's ${fmt(agentChange.note.value, "AMD")}: ${explorer(s5.r.transactionHash)} (gas ${s5.r.gasUsed}, prove ${s5.ms} ms)`);

  const bal = (ws: Wallet, a: Hex) => ws.unspent(a).reduce((x, o) => x + o.note.value, 0n);
  console.log(`owner private: ${fmt(bal(ownerW, AMD), "AMD")}, ${fmt(bal(ownerW, AMZN), "AMZN")} | agent: ${fmt(bal(agentW, AMZN), "AMZN")}`);
}

await main();
