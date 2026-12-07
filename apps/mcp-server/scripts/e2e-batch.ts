/**
 * Batch auctions end to end on a fresh anvil FORK of Robinhood Chain testnet, with real proofs:
 *
 *   1. start anvil (a new fork every run, so it is never stale) and deploy Pool v3 with
 *      contracts/script/DeployPoolV3.s.sol, signed by anvil's own test account #0
 *   2. shield 0.2 AMD and 0.2 AMZN to a fresh owner phrase, from the testnet deployer's address
 *      impersonated on the fork (no key needed)
 *   3. start a local relayer with a batch solver against the fork (anvil's test account #1)
 *   4. drive the real `shorproof-mcp serve` over stdio, as an MCP client would:
 *      a. place_order 0.05 AMD -> AMZN (above the auto-approve size: the human is asked, says yes)
 *      b. place_order 0.03 AMZN -> AMD (no question), and 0.01 AMD -> AMZN
 *      c. cancel_order the 0.01 AMD order: amount and fee come back
 *      d. close the window (the fork's clock only) and let the solver settle the batch: both
 *         remaining orders fill at one price, and the private balances add up exactly
 *
 * Needs anvil and forge on PATH, and the proving setup (SHORPROOF_CRS_DIR, default
 * apps/web/public/crs). Reads no .env: every key it uses is one of anvil's published test keys.
 * Route allowlist entries are written straight into the fork's storage (Pool slot 1068) instead of
 * waiting out the 2-day timelock, which contracts/test/DeployPoolV3.t.sol covers.
 *
 *   pnpm --filter @shorproof/mcp-server e2e:batch
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, encodeAbiParameters, erc20Abi, http, keccak256, type Hex } from "viem";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { POOL_V2_TESTNET, robinhoodTestnet } from "@shorproof/chain";
import {
  accountFromEntropy,
  assetField,
  bytesToHex,
  completeCommitment,
  partialCommitment,
  poolAbi,
  randomField,
  sealOpening,
  type Note,
} from "@shorproof/sdk";
import { parseAmount } from "../src/amounts";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = join(HERE, "..");
const ROOT = join(APP, "../..");
const FORK_URL = process.env.E2E_FORK_URL ?? "https://rpc.testnet.chain.robinhood.com";
const PORT = Number(process.env.E2E_ANVIL_PORT ?? 8549);
const RELAYER_PORT = Number(process.env.E2E_RELAYER_PORT ?? 8790);
const RPC = `http://127.0.0.1:${PORT}`;
const RELAYER = `http://127.0.0.1:${RELAYER_PORT}`;
// anvil's published dev accounts #0 and #1 (in every anvil's startup banner; never real keys)
const ANVIL_0 = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ANVIL_1 = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
// the testnet deployer's public address, which holds faucet AMD and AMZN
const HOLDER = "0x1fda0dfaaa7a992e10df5cad7ddb876d58249899" as Hex;
const AMD = "0x71178bac73cbeb415514eb542a8995b82669778d" as Hex;
const AMZN = "0x5884ad2f920c162cfbbacc88c9c51aa75ec09e02" as Hex;
const ROUTE_SLOT = 1068n;
const WINDOW = 600;

const children: ChildProcess[] = [];
const stopAll = () => {
  for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
};
process.on("exit", stopAll);
process.on("SIGINT", () => process.exit(130));

const must = (cond: unknown, what: string) => {
  if (!cond) throw new Error(`FAILED: ${what}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const prefixed = (tag: string, c: ChildProcess) => {
  const out = (b: Buffer) => {
    for (const line of b.toString().split("\n")) if (line.trim()) process.stderr.write(`[${tag}] ${line}\n`);
  };
  c.stdout?.on("data", out);
  c.stderr?.on("data", out);
};

const nowSec = Math.floor(Date.now() / 1000);
if (86_400 - (nowSec % 86_400) < 20 * 60) throw new Error("within 20 minutes of UTC midnight: proofs are bound to the day, run it later");

// ------------------------------------------------------------------ 1. fork + deploy

const anvil = spawn("anvil", ["--fork-url", FORK_URL, "--code-size-limit", "98304", "--port", String(PORT), "--silent"], { stdio: ["ignore", "pipe", "pipe"] });
children.push(anvil);
prefixed("anvil", anvil);
const pub = createPublicClient({ chain: robinhoodTestnet, transport: http(RPC) });
for (let i = 0; ; i++) {
  try {
    await pub.getChainId();
    break;
  } catch {
    if (i > 60) throw new Error("anvil didn't start");
    await sleep(500);
  }
}
const version = String(await pub.request({ method: "web3_clientVersion" as never }));
if (!/anvil/i.test(version) || (await pub.getChainId()) !== robinhoodTestnet.id) throw new Error(`refusing: ${RPC} is not an anvil fork of testnet`);
const rpc = (method: string, params: unknown[]) => pub.request({ method: method as never, params: params as never });
const chainNow = async () => Number((await pub.getBlock({ blockTag: "latest" })).timestamp);

// Leave enough of the window for four proofs and transactions. Only the fork's clock moves, and by
// at most 4 minutes, well inside the server's 10-minute deadlines.
{
  const t = await chainNow();
  if (WINDOW - (t % WINDOW) < 240) {
    await rpc("evm_setNextBlockTimestamp", [(Math.floor(t / WINDOW) + 1) * WINDOW + 1]);
    await rpc("evm_mine", []);
  }
}

const dir = mkdtempSync(join(tmpdir(), "shorproof-e2e-batch-"));
const deployBlock = await pub.getBlockNumber();
const forgeOut = execFileSync("forge", ["script", "script/DeployPoolV3.s.sol", "--rpc-url", RPC, "--broadcast"], {
  cwd: join(ROOT, "contracts"),
  env: { ...process.env, TESTNET_DEPLOYER_PRIVATE_KEY: ANVIL_0, TESTNET_GUARDIAN: "", FOUNDRY_BROADCAST: join(dir, "broadcast") },
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
  maxBuffer: 64 << 20,
});
const logged = (label: string): Hex => {
  const m = forgeOut.match(new RegExp(`${label.replace(/[()]/g, "\\$&")}:\\s*(0x[0-9a-fA-F]{40})`));
  if (!m) throw new Error(`deploy output has no ${label}`);
  return m[1]!.toLowerCase() as Hex;
};
const POOL = logged("Pool v3 (BatchPool)");
const HATCH = logged("BatchHatch");
for (const route of POOL_V2_TESTNET.swap!.routes) {
  const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [keccak256(route), ROUTE_SLOT]));
  await rpc("anvil_setStorageAt", [POOL, slot, `0x${"0".repeat(63)}1`]);
  must(await pub.readContract({ address: POOL, abi: poolAbi, functionName: "routeAllowed", args: [keccak256(route)] }), "route storage slot");
}
console.log(`1. deployed Pool v3 on the fork: ${POOL} (BatchHatch ${HATCH}); routes allowed in storage`);

// ------------------------------------------------------------------ 2. shield

const entropy = crypto.getRandomValues(new Uint8Array(32));
const owner = accountFromEntropy(entropy, { network: "testnet", pool: POOL });
await rpc("anvil_impersonateAccount", [HOLDER]);
await rpc("anvil_setBalance", [HOLDER, "0x56bc75e2d63100000"]);
const holder = createWalletClient({ account: HOLDER, chain: robinhoodTestnet, transport: http(RPC) });
const SHIELD = 2n * 10n ** 17n;
for (const token of [AMD, AMZN]) {
  const note: Note = { npk: owner.spend.npk, asset: assetField(token), value: SHIELD, rho: randomField(), policyHash: 0n };
  const partial = partialCommitment(note.npk, note.rho, 0n);
  const cm = completeCommitment(partial, note.asset, SHIELD);
  await pub.waitForTransactionReceipt({ hash: await holder.writeContract({ address: token, abi: erc20Abi, functionName: "approve", args: [POOL, SHIELD] }) });
  const r = await pub.waitForTransactionReceipt({
    hash: await holder.writeContract({ address: POOL, abi: poolAbi, functionName: "shield", args: [token, SHIELD, partial, bytesToHex(sealOpening(owner.kem.publicKey, note, cm))] }),
  });
  must(r.status === "success", "shield");
}
await rpc("anvil_stopImpersonatingAccount", [HOLDER]);
console.log("2. shielded 0.2 AMD and 0.2 AMZN to a fresh owner phrase");

// ------------------------------------------------------------------ 3. relayer + solver

const FEE = 5n * 10n ** 13n; // 0.00005 of the input token per order
// Every variable the relayer reads is set here: it loads the repo .env only for unset ones, and
// this run must never reach anything but the fork.
const relayer = spawn("npx", ["tsx", "src/server.ts"], {
  cwd: join(ROOT, "services/relayer"),
  env: {
    PATH: process.env.PATH!,
    HOME: process.env.HOME!,
    RELAYER_CHAIN_ID: "46630",
    ROBINHOOD_TESTNET_RPC_URL: RPC,
    RELAYER_PRIVATE_KEY: ANVIL_1,
    RELAYER_PORT: String(RELAYER_PORT),
    SHORPROOF_POOL_TESTNET: POOL,
    RELAYER_EXTRA_POOLS: "",
    RELAYER_BATCH_POOLS: POOL,
    RELAYER_SOLVER_SEED: `0x${randomBytes(32).toString("hex")}`,
    RELAYER_V4_QUOTER: POOL_V2_TESTNET.swap!.quoter,
    RELAYER_DATA_DIR: join(dir, "relayer-data"),
    RELAYER_SETTLE_DELAY_SECONDS: "5",
    RELAYER_SOLVER_TICK_SECONDS: "3",
    RELAYER_MIN_FEES: "{}",
    RELAYER_DEFAULT_MIN_FEE: FEE.toString(),
    RELAYER_MIN_DEADLINE_SECONDS: "120",
    RELAYER_MAX_QUEUED: "8",
    RELAYER_MIN_ETH_WEI: "0",
    RELAYER_ALLOWED_ORIGIN: "*",
    RELAYER_BATCH_CIRCUIT: join(ROOT, "services/relayer/circuits/batch.json"),
  },
  stdio: ["ignore", "pipe", "pipe"],
});
children.push(relayer);
prefixed("relayer", relayer);
for (let i = 0; ; i++) {
  try {
    const info = (await (await fetch(`${RELAYER}/info`)).json()) as { solver?: { pools: string[] } };
    must(info.solver?.pools.map((p) => p.toLowerCase()).includes(POOL), "relayer runs a solver for the pool");
    break;
  } catch (e) {
    if (i > 120 || (e instanceof Error && e.message.startsWith("FAILED"))) throw e;
    await sleep(500);
  }
}
console.log(`3. relayer with a batch solver on ${RELAYER}`);

// ------------------------------------------------------------------ 4. MCP

const keyfile = join(dir, "keys.json");
const cfgFile = join(dir, "owner.json");
const deployment = join(dir, "pool-v3.json");
writeFileSync(keyfile, JSON.stringify({ [`owner-entropy:${POOL}`]: bytesToHex(entropy) }), { mode: 0o600 });
writeFileSync(
  cfgFile,
  JSON.stringify({ mode: "owner", relayerUrl: RELAYER, rpcUrl: RPC, autoApproveUpTo: { AMD: "0.03", AMZN: "0.05" }, autoApproveDailyUpTo: { AMD: "0.2", AMZN: "0.2" } }),
);
writeFileSync(deployment, JSON.stringify({ ...POOL_V2_TESTNET, deployBlock: deployBlock.toString(), pool: POOL, batch: { hatch: HATCH } }));

const asked: string[] = [];
const client = new Client({ name: "e2e-batch", version: "0" }, { capabilities: { elicitation: {} } });
client.setRequestHandler(ElicitRequestSchema, async (req) => {
  asked.push(String((req.params as { message: string }).message));
  return { action: "accept", content: { approve: true } };
});
await client.connect(
  new StdioClientTransport({
    command: "npx",
    args: ["tsx", "src/cli.ts", "serve"],
    cwd: APP,
    env: {
      PATH: process.env.PATH!,
      HOME: process.env.HOME!,
      SHORPROOF_MCP_KEYFILE: keyfile,
      SHORPROOF_MCP_CONFIG: cfgFile,
      SHORPROOF_MCP_DEPLOYMENT: deployment,
      SHORPROOF_RPC_URL: RPC,
      SHORPROOF_RELAYER_URL: RELAYER,
      SHORPROOF_CRS_DIR: process.env.SHORPROOF_CRS_DIR ?? join(ROOT, "apps/web/public/crs"),
    },
    stderr: "inherit",
  }),
);
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 })) as { content: { text: string }[]; isError?: boolean };
  const t = r.content[0]!.text;
  let json: any = null;
  try {
    json = JSON.parse(t);
  } catch {
    /* an error message */
  }
  return { ok: !r.isError, text: t, json };
};
type Order = { id: string; state: string; sell: string; buy: string; amountIn: string; batchClosesAt: string; received?: string };
const balances = async () => {
  const b = await call("get_private_balance");
  must(b.ok, b.text);
  const m = new Map<string, bigint>();
  for (const x of b.json.balances as { token: string; amount: string }[]) m.set(x.token, parseAmount(x.amount));
  return m;
};
const units = (s: string) => parseAmount(s.split(" ")[0]!);
const fmt = (v: bigint) => `${v / 10n ** 18n}.${(v % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "") || "0"}`;

const { tools } = await client.listTools();
must(["place_order", "list_orders", "cancel_order"].every((n) => tools.some((t) => t.name === n)), "the order tools are listed");
const bal0 = await balances();
must(bal0.get("AMD") === SHIELD && bal0.get("AMZN") === SHIELD, `owner sees 0.2 AMD and 0.2 AMZN: ${[...bal0]}`);

const a = await call("place_order", { sell: "AMD", buy: "AMZN", amount: "0.05" });
must(a.ok && a.json.state === "open" && asked.length === 1, `0.05 AMD order after a yes: ${a.text}`);
console.log(`4a. order ${a.json.id}: 0.05 AMD -> at least ${a.json.limit} (human asked, said yes; proof ${a.json.proveMs} ms)`);
const b = await call("place_order", { sell: "AMZN", buy: "AMD", amount: "0.03" });
must(b.ok && b.json.state === "open" && asked.length === 1, `0.03 AMZN order without a question: ${b.text}`);
const c = await call("place_order", { sell: "AMD", buy: "AMZN", amount: "0.01" });
must(c.ok && c.json.state === "open" && asked.length === 1, `0.01 AMD order: ${c.text}`);
console.log(`4b. orders ${b.json.id} (0.03 AMZN -> AMD) and ${c.json.id} (0.01 AMD -> AMZN), no question asked`);
const batch = a.json.id.split("-")[0];
must([b, c].every((x) => x.json.id.startsWith(`${batch}-`)), "all three joined the same batch");
const held = await balances();
must(held.get("AMD") === SHIELD - 6n * 10n ** 16n - 2n * FEE && held.get("AMZN") === SHIELD - 3n * 10n ** 16n - FEE, `escrowed amounts and fees left the balance: ${[...held]}`);

const x = await call("cancel_order", { id: c.json.id });
must(x.ok && x.json.state === "cancelled", `cancel: ${x.text}`);
const afterCancel = await balances();
must(afterCancel.get("AMD") === SHIELD - 5n * 10n ** 16n - FEE, `the cancel returned 0.01 AMD and its fee: ${[...afterCancel]}`);
console.log(`4c. cancelled ${c.json.id}: 0.01 AMD and its fee are back (proof ${x.json.proveMs} ms)`);
const again = await call("cancel_order", { id: c.json.id });
must(!again.ok && /already cancelled/.test(again.text), `a second cancel is refused: ${again.text}`);

// Close the window on the fork's clock and let the solver settle.
const closes = Date.parse(a.json.batchClosesAt) / 1000;
await rpc("evm_setNextBlockTimestamp", [Math.max(closes + 30, (await chainNow()) + 1)]);
await rpc("evm_mine", []);
let orders: Order[] = [];
for (let i = 0; ; i++) {
  await sleep(3000);
  await rpc("evm_mine", []);
  const l = await call("list_orders");
  must(l.ok, l.text);
  orders = l.json.orders;
  if (orders.every((o) => o.state !== "open")) break;
  if (i > 60) throw new Error(`FAILED: the solver didn't settle within 3 minutes: ${l.text}`);
}
const oa = orders.find((o) => o.id === a.json.id)!;
const ob = orders.find((o) => o.id === b.json.id)!;
must(oa.state === "filled" && ob.state === "filled", `both remaining orders filled: ${JSON.stringify(orders)}`);
const gotAmzn = units(oa.received!);
const gotAmd = units(ob.received!);
must(units(oa.received!) >= units(a.json.limit) && gotAmd >= units(b.json.limit), "fills meet their limits");
const bal1 = await balances();
must(bal1.get("AMD") === SHIELD - 5n * 10n ** 16n - FEE + gotAmd, `AMD adds up: ${[...bal1]}`);
must(bal1.get("AMZN") === SHIELD - 3n * 10n ** 16n - FEE + gotAmzn, `AMZN adds up: ${[...bal1]}`);
// One price: AMD sellers' AMZN per AMD and AMZN sellers' AMD per AMZN are each other's inverse,
// up to the floor on each fill.
const p1 = (gotAmzn * 10n ** 18n) / (5n * 10n ** 16n);
const p2 = (3n * 10n ** 16n * 10n ** 18n) / gotAmd;
must(p1 > p2 - p2 / 1000n && p1 < p2 + p2 / 1000n, `one price for both sides: ${fmt(p1)} vs ${fmt(p2)}`);
console.log(`4d. settled by the solver at one price (${fmt(p1)} AMZN per AMD): 0.05 AMD -> ${oa.received}, 0.03 AMZN -> ${ob.received}`);
console.log(`    private balance: ${fmt(bal1.get("AMD")!)} AMD, ${fmt(bal1.get("AMZN")!)} AMZN; it adds up exactly`);

await client.close();
stopAll();
console.log("batch e2e on the fork: all steps passed");
process.exit(0);
