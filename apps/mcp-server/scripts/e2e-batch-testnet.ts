/**
 * Batch auctions end to end on Robinhood Chain TESTNET, through the public relayer and its solver:
 *
 *   1. shield 0.3 AMD and 0.3 AMZN to a fresh owner phrase, from the testnet deployer (.env)
 *   2. with the MCP server's Trader (the code behind place_order / cancel_order / list_orders),
 *      pinned to Pool v3 from deployments/testnet-pool-v3.json:
 *      a. place 0.15 AMD -> AMZN (above the auto-approve size: the approval callback is asked)
 *      b. place 0.1 AMZN -> AMD and 0.1 AMD -> AMZN
 *      c. cancel the 0.1 AMD order: amount and fee come back
 *      d. wait for the real 10-minute window to close; the public solver settles the batch
 *   3. check both remaining orders filled at one price and the private balances add up
 *
 * The MCP server itself stays pinned to Pool v2 (and refuses a deployment file off localhost), so
 * this script builds the Trader with an explicit Pool v3 deployment instead.
 *
 *   E2E_RELAYER_URL=https://relay.shorproof.dev pnpm --filter @shorproof/mcp-server e2e:batch:testnet
 *
 * Needs .env (TESTNET_DEPLOYER_PRIVATE_KEY), the proving setup (SHORPROOF_CRS_DIR, default
 * apps/web/public/crs) and about 15 minutes. The owner's entropy is written (mode 600) to
 * E2E_OUT_DIR so the notes can be recovered if a step fails.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, erc20Abi, hexToBytes, http, keccak256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { POOL_V2_TESTNET, type PoolDeployment, robinhoodTestnet } from "@shorproof/chain";
import {
  accountFromEntropy,
  assetField,
  batchPoolAbi,
  bytesToHex,
  completeCommitment,
  partialCommitment,
  poolAbi,
  randomField,
  sealOpening,
  type Note,
} from "@shorproof/sdk";
import { parseAmount } from "../src/amounts";
import { loadConfig } from "../src/config";
import { AutoApproveLedger } from "../src/ledger";
import { LocalProver } from "../src/prover";
import { Trader } from "../src/trader";
import { PoolWallet } from "../src/wallet";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../../..");
process.loadEnvFile(join(ROOT, ".env"));
const RELAYER = process.env.E2E_RELAYER_URL;
if (!RELAYER) throw new Error("set E2E_RELAYER_URL (every order goes through a relayer)");
const RPC = process.env.ROBINHOOD_TESTNET_RPC_URL ?? robinhoodTestnet.rpcUrls.default.http[0]!;
const OUT = process.env.E2E_OUT_DIR ?? join(tmpdir(), "shorproof-e2e-batch-testnet");
mkdirSync(OUT, { recursive: true, mode: 0o700 });
process.env.SHORPROOF_CRS_DIR ??= join(ROOT, "apps/web/public/crs");

const V3 = JSON.parse(readFileSync(join(ROOT, "deployments/testnet-pool-v3.json"), "utf8"));
const POOL = (V3.pool as string).toLowerCase() as Hex;
const deployment: PoolDeployment = { ...POOL_V2_TESTNET, pool: POOL, deployBlock: BigInt(V3.deployBlock), batch: { hatch: V3.contracts.hatch } };
const AMD = "0x71178bac73cbeb415514eb542a8995b82669778d" as Hex;
const AMZN = "0x5884ad2f920c162cfbbacc88c9c51aa75ec09e02" as Hex;
const WINDOW = 600;
const EXPLORER = "https://explorer.testnet.chain.robinhood.com/tx/";

const must = (cond: unknown, what: string) => {
  if (!cond) throw new Error(`FAILED: ${what}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const units = (s: string) => parseAmount(s.split(" ")[0]!);
const fmt = (v: bigint) => `${v / 10n ** 18n}.${(v % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "") || "0"}`;
const log: Record<string, unknown> = { pool: POOL, relayer: RELAYER, startedAt: new Date().toISOString() };
const save = () => writeFileSync(join(OUT, "result.json"), JSON.stringify(log, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));

const pub = createPublicClient({ chain: robinhoodTestnet, transport: http(RPC) });
must((await pub.getChainId()) === robinhoodTestnet.id, "RPC is Robinhood Chain testnet");
must(await pub.readContract({ address: POOL, abi: poolAbi, functionName: "routeAllowed", args: [keccak256(POOL_V2_TESTNET.swap!.routes[0]!)] }), "AMZN/AMD route is allowed on Pool v3");
const nowSec = Math.floor(Date.now() / 1000);
if (86_400 - (nowSec % 86_400) < 30 * 60) throw new Error("within 30 minutes of UTC midnight: proofs are bound to the day, run it later");
const info = (await (await fetch(`${RELAYER}/info`)).json()) as { relayer: string; solver?: { pools: string[] } };
must(info.solver?.pools.map((p) => p.toLowerCase()).includes(POOL), `the relayer runs a solver for ${POOL}`);
console.log(`0. relayer ${RELAYER} (${info.relayer}) runs a solver for Pool v3 ${POOL}`);

// ------------------------------------------------------------------ 1. shield

// E2E_RESUME_ENTROPY_FILE: reuse an owner whose 0.3 AMD and 0.3 AMZN are already shielded (a
// rerun after a failure past step 1), instead of shielding again.
const RESUME = process.env.E2E_RESUME_ENTROPY_FILE;
const entropy = RESUME ? hexToBytes(readFileSync(RESUME, "utf8").trim() as Hex) : crypto.getRandomValues(new Uint8Array(32));
if (!RESUME) writeFileSync(join(OUT, "owner-entropy.hex"), bytesToHex(entropy), { mode: 0o600 });
const owner = accountFromEntropy(entropy, { network: "testnet", pool: POOL });
const depositor = privateKeyToAccount(process.env.TESTNET_DEPLOYER_PRIVATE_KEY as Hex);
const dep = createWalletClient({ account: depositor, chain: robinhoodTestnet, transport: http(RPC) });
const SHIELD = 3n * 10n ** 17n;
const txs: { step: string; hash: Hex; gas?: bigint }[] = [];
const receipt = async (step: string, hash: Hex) => {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  must(r.status === "success", `${step}: ${hash}`);
  if (r.blockNumber > seenBlock) seenBlock = r.blockNumber;
  txs.push({ step, hash, gas: r.gasUsed });
  log.txs = txs;
  save();
  return r;
};
const startBlock = await pub.getBlockNumber();
// The wallet must read logs at least up to the last shield: a load-balanced RPC can confirm a
// receipt before its log index has that block (the first run missed the AMZN note that way).
let seenBlock = 0n;
for (const [sym, token] of RESUME ? [] : ([["AMD", AMD], ["AMZN", AMZN]] as const)) {
  const note: Note = { npk: owner.spend.npk, asset: assetField(token), value: SHIELD, rho: randomField(), policyHash: 0n };
  const partial = partialCommitment(note.npk, note.rho, 0n);
  const cm = completeCommitment(partial, note.asset, SHIELD);
  await receipt(`approve ${sym}`, await dep.writeContract({ address: token, abi: erc20Abi, functionName: "approve", args: [POOL, SHIELD] }));
  await receipt(
    `shield 0.3 ${sym}`,
    await dep.writeContract({ address: POOL, abi: poolAbi, functionName: "shield", args: [token, SHIELD, partial, bytesToHex(sealOpening(owner.kem.publicKey, note, cm))] }),
  );
}
console.log(RESUME ? "1. resumed the owner from the earlier run (0.3 AMD and 0.3 AMZN already shielded)" : "1. shielded 0.3 AMD and 0.3 AMZN to a fresh owner phrase");

// ------------------------------------------------------------------ 2. orders through the public relayer

const cfg = loadConfig(
  { mode: "owner", relayerUrl: RELAYER, rpcUrl: RPC, autoApproveUpTo: { AMD: "0.11", AMZN: "0.11" }, autoApproveDailyUpTo: { AMD: "1", AMZN: "1" }, maxFeeBps: 200 },
  deployment,
);
const ledger = new AutoApproveLedger(join(OUT, "ledger.json"));
const wallet = new PoolWallet(owner, pub as never, POOL, deployment.deployBlock, 0n, true);
const trader = new Trader({ config: cfg, client: pub as never, prover: new LocalProver(), ledger }, wallet);
const asked: string[] = [];
const approve = async (s: unknown) => {
  asked.push(JSON.stringify(s));
  return true;
};
const balances = async () => {
  await wallet.exclusive(() => wallet.sync(seenBlock || undefined));
  const m = new Map<string, bigint>();
  for (const [asset, b] of wallet.balances()) m.set(asset.toLowerCase() === AMD ? "AMD" : asset.toLowerCase() === AMZN ? "AMZN" : asset, b.total);
  return m;
};

const bal0 = await balances();
must(bal0.get("AMD") === SHIELD && bal0.get("AMZN") === SHIELD, `owner sees 0.3 AMD and 0.3 AMZN: ${[...bal0]}`);

// Approval is judged on amount + solver fee: 0.1 + 0.001 is under 0.11 (no question), 0.15 + 0.001 isn't.
// Leave enough of the window for three orders and a cancel (about a minute each, worst case).
const chainNow = async () => Number((await pub.getBlock({ blockTag: "latest" })).timestamp);
{
  const left = WINDOW - ((await chainNow()) % WINDOW);
  if (left < 330) {
    console.log(`   ${left}s left in this window; waiting for the next one`);
    await sleep((left + 15) * 1000);
  }
}

const A = await trader.placeOrder("AMD", "AMZN", parseAmount("0.15"), undefined, approve);
await receipt("place order 0.15 AMD -> AMZN", A.tx);
must(A.state === "open" && asked.length === 1, `0.15 AMD order after a yes: ${JSON.stringify(A)}`);
console.log(`2a. order ${A.id}: 0.15 AMD -> at least ${A.limit} (approval asked; proof ${A.proveMs} ms) ${EXPLORER}${A.tx}`);
const B = await trader.placeOrder("AMZN", "AMD", parseAmount("0.1"), undefined, approve);
await receipt("place order 0.1 AMZN -> AMD", B.tx);
const C = await trader.placeOrder("AMD", "AMZN", parseAmount("0.1"), undefined, approve);
await receipt("place order 0.1 AMD -> AMZN (to cancel)", C.tx);
must(B.state === "open" && C.state === "open" && asked.length === 1, "the two smaller orders went in without a question");
const batch = A.id.split("-")[0];
must([B, C].every((x) => x.id.startsWith(`${batch}-`)), `all three joined batch ${batch}: ${A.id} ${B.id} ${C.id}`);
console.log(`2b. orders ${B.id} (0.1 AMZN -> AMD) and ${C.id} (0.1 AMD -> AMZN)`);
const info2 = (await (await fetch(`${RELAYER}/info`)).json()) as { minFees: Record<string, string>; defaultMinFee: string };
const feeOf = (t: Hex) => BigInt(info2.minFees[t] ?? info2.defaultMinFee);
const held = await balances();
log.fees = { AMD: feeOf(AMD), AMZN: feeOf(AMZN) };
must(held.get("AMD")! <= SHIELD - parseAmount("0.25") && held.get("AMZN")! <= SHIELD - parseAmount("0.1"), `escrowed amounts left the balance: ${[...held]}`);

const X = await trader.cancelOrder(C.id);
await receipt("cancel the 0.1 AMD order", X.tx);
must(X.state === "cancelled", `cancel: ${JSON.stringify(X)}`);
const afterCancel = await balances();
must(afterCancel.get("AMD")! - held.get("AMD")! === parseAmount("0.1") + feeOf(AMD), `the cancel returned 0.1 AMD and its fee: ${[...afterCancel]}`);
console.log(`2c. cancelled ${C.id}: 0.1 AMD and its fee are back (proof ${X.proveMs} ms) ${EXPLORER}${X.tx}`);
log.orders = { A, B, C, cancel: X };
save();

// ------------------------------------------------------------------ 3. the public solver settles

const closes = Date.parse(A.batchClosesAt) / 1000;
console.log(`3. waiting for the window to close at ${A.batchClosesAt} and for the solver to settle…`);
let orders = await trader.listOrders();
for (let i = 0; ; i++) {
  orders = await trader.listOrders();
  if (orders.filter((o) => o.id === A.id || o.id === B.id).every((o) => o.state !== "open")) break;
  if (Date.now() / 1000 > closes + 15 * 60) throw new Error(`FAILED: not settled 15 minutes after the window closed: ${JSON.stringify(orders)}`);
  await sleep(15_000);
}
const oa = orders.find((o) => o.id === A.id)!;
const ob = orders.find((o) => o.id === B.id)!;
must(oa.state === "filled" && ob.state === "filled", `both remaining orders filled: ${JSON.stringify(orders)}`);
const gotAmzn = units(oa.received!);
const gotAmd = units(ob.received!);
must(gotAmzn >= units(A.limit) && gotAmd >= units(B.limit), "fills meet their limits");

// The settlement transaction: the Pool's BatchSettled log for this batch.
const settled = await pub.getContractEvents({ address: POOL, abi: batchPoolAbi, eventName: "BatchSettled", fromBlock: startBlock, toBlock: "latest" });
must(settled.length >= 1, "a BatchSettled log since the run started");
const settleTx = settled[settled.length - 1]!.transactionHash as Hex;
const sr = await pub.getTransactionReceipt({ hash: settleTx });
txs.push({ step: "settle (public solver)", hash: settleTx, gas: sr.gasUsed });
if (sr.blockNumber > seenBlock) seenBlock = sr.blockNumber;

const bal1 = await balances();
const amdNow = bal1.get("AMD")!;
const amznNow = bal1.get("AMZN")!;
must(amdNow === SHIELD - parseAmount("0.15") - feeOf(AMD) + gotAmd, `AMD adds up: ${fmt(amdNow)}`);
must(amznNow === SHIELD - parseAmount("0.1") - feeOf(AMZN) + gotAmzn, `AMZN adds up: ${fmt(amznNow)}`);
const p1 = (gotAmzn * 10n ** 18n) / parseAmount("0.15");
const p2 = (parseAmount("0.1") * 10n ** 18n) / gotAmd;
must(p1 > p2 - p2 / 1000n && p1 < p2 + p2 / 1000n, `one price for both sides: ${fmt(p1)} vs ${fmt(p2)}`);
log.result = { price: `${fmt(p1)} AMZN per AMD`, gotAmzn, gotAmd, balances: { AMD: amdNow, AMZN: amznNow } };
log.txs = txs;
log.finishedAt = new Date().toISOString();
save();
console.log(`3. settled by the public solver at one price (${fmt(p1)} AMZN per AMD): 0.15 AMD -> ${oa.received}, 0.1 AMZN -> ${ob.received}`);
console.log(`   ${EXPLORER}${settleTx} (gas ${sr.gasUsed})`);
console.log(`   private balance: ${fmt(amdNow)} AMD, ${fmt(amznNow)} AMZN; it adds up exactly`);
for (const t of txs) console.log(`   ${t.step}: ${t.hash} gas ${t.gas}`);
console.log("batch e2e on testnet: all steps passed");
process.exit(0);
