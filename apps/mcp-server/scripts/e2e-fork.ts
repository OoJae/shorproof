/**
 * End-to-end on an anvil FORK of Robinhood Chain testnet: a scripted MCP client drives the real
 * `shorproof-mcp serve` process over stdio, with real proofs, against the real Pool v2 contracts.
 *
 *   1. shield 0.2 AMD to a fresh owner phrase (deployer key, fork only)
 *   2. owner-mode server: balance, quote, a swap under the auto-approve size (no question asked),
 *      a bigger swap (the client is asked and says yes), a declined swap (nothing sent), and a
 *      small swap past the 24-hour auto-approve total (asked, declined)
 *   3. CLI: issue agent 0 under a policy and fund it (the owner's terminal, not MCP)
 *   4. agent-mode server: policy, a swap within it, one over its size cap (refused), then
 *      a third swap once today's tickets are spent (refused)
 *   5. CLI: revoke agent 0, and the owner's balance shows the funds back
 *
 * Needs, already running:
 *   anvil --fork-url https://rpc.testnet.chain.robinhood.com --code-size-limit 98304 --port 8545
 *   a relayer on :8787 against the fork serving the v2 pool (see the commands in docs/MCP.md)
 * and the proving setup (SHORPROOF_CRS_DIR, e.g. apps/web/public/crs).
 *
 * Route allowlist entries are written straight into the fork's storage (Pool slot 1068), so no
 * 2-day wait. Refuses to run against anything that isn't an anvil fork.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createPublicClient, createWalletClient, encodeAbiParameters, erc20Abi, http, keccak256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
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

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = join(HERE, "..");
const ROOT = join(APP, "../..");
const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8545";
const RELAYER = process.env.FORK_RELAYER ?? "http://127.0.0.1:8787";
const POOL = POOL_V2_TESTNET.pool.toLowerCase() as Hex;
const AMD = "0x71178bac73cbeb415514eb542a8995b82669778d" as Hex;
const ROUTE_SLOT = 1068n;

const env: Record<string, string> = {};
for (const line of readFileSync(join(ROOT, ".env"), "utf8").split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]!] = m[2]!.trim();
}
const pub = createPublicClient({ chain: robinhoodTestnet, transport: http(RPC) });
const version = String(await pub.request({ method: "web3_clientVersion" as never }));
if (!/anvil/i.test(version)) throw new Error(`refusing: ${RPC} is not an anvil fork (${version})`);

// ------------------------------------------------------------------ fork setup

for (const route of POOL_V2_TESTNET.swap!.routes) {
  const id = keccak256(route);
  const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [id, ROUTE_SLOT]));
  await pub.request({ method: "anvil_setStorageAt" as never, params: [POOL, slot, `0x${"0".repeat(63)}1`] as never });
  const on = await pub.readContract({ address: POOL, abi: poolAbi, functionName: "routeAllowed", args: [id] });
  if (!on) throw new Error("route storage slot is wrong");
}

const dir = mkdtempSync(join(tmpdir(), "shorproof-mcp-e2e-"));
const keyfile = join(dir, "keys.json");
const ownerCfg = join(dir, "owner.json");
const agentCfg = join(dir, "agent.json");
const common = { relayerUrl: RELAYER, rpcUrl: RPC };
writeFileSync(ownerCfg, JSON.stringify({ ...common, mode: "owner", autoApproveUpTo: { AMD: "0.03" }, autoApproveDailyUpTo: { AMD: "0.03" } }));
writeFileSync(agentCfg, JSON.stringify({ ...common, mode: "agent" }));
const entropy = crypto.getRandomValues(new Uint8Array(32));
writeFileSync(keyfile, JSON.stringify({ [`owner-entropy:${POOL}`]: bytesToHex(entropy) }), { mode: 0o600 });
const owner = accountFromEntropy(entropy, { network: "testnet", pool: POOL });
const childEnv = {
  ...(process.env as Record<string, string>),
  SHORPROOF_MCP_KEYFILE: keyfile,
  SHORPROOF_CRS_DIR: process.env.SHORPROOF_CRS_DIR ?? join(ROOT, "apps/web/public/crs"),
};

// 1. shield 0.2 AMD to the owner
const depositor = privateKeyToAccount(env.TESTNET_DEPLOYER_PRIVATE_KEY as Hex);
const wallet = createWalletClient({ account: depositor, chain: robinhoodTestnet, transport: http(RPC) });
const amount = 2n * 10n ** 17n;
const note: Note = { npk: owner.spend.npk, asset: assetField(AMD), value: amount, rho: randomField(), policyHash: 0n };
const partial = partialCommitment(note.npk, note.rho, 0n);
const cm = completeCommitment(partial, note.asset, amount);
await pub.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: AMD, abi: erc20Abi, functionName: "approve", args: [POOL, amount] }) });
const s1 = await pub.waitForTransactionReceipt({
  hash: await wallet.writeContract({ address: POOL, abi: poolAbi, functionName: "shield", args: [AMD, amount, partial, bytesToHex(sealOpening(owner.kem.publicKey, note, cm))] }),
});
if (s1.status !== "success") throw new Error("shield reverted");
console.log("1. shielded 0.2 AMD to a fresh owner phrase");

// ------------------------------------------------------------------ MCP client

async function connect(config: string, answer: () => boolean) {
  const asked: string[] = [];
  const client = new Client({ name: "e2e", version: "0" }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(ElicitRequestSchema, async (req) => {
    asked.push(String((req.params as { message: string }).message));
    return answer() ? { action: "accept", content: { approve: true } } : { action: "decline" };
  });
  await client.connect(
    new StdioClientTransport({ command: "npx", args: ["tsx", "src/cli.ts", "serve"], cwd: APP, env: { ...childEnv, SHORPROOF_MCP_CONFIG: config }, stderr: "inherit" }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 })) as { content: { text: string }[]; isError?: boolean };
    const t = r.content[0]!.text;
    return { ok: !r.isError, text: t, json: (() => { try { return JSON.parse(t); } catch { return null; } })() };
  };
  return { client, call, asked };
}
const must = (cond: unknown, what: string) => {
  if (!cond) throw new Error(`FAILED: ${what}`);
};

// 2. owner mode
let yes = true;
const o = await connect(ownerCfg, () => yes);
const bal0 = await o.call("get_private_balance");
must(bal0.ok && bal0.json.balances.some((b: { token: string; amount: string }) => b.token === "AMD" && b.amount === "0.2"), `owner sees 0.2 AMD: ${bal0.text}`);
const q = await o.call("get_quote", { sell: "AMD", buy: "AMZN", amount: "0.02" });
must(q.ok && q.json.needsApproval === false, `quote: ${q.text}`);
console.log(`2a. quote 0.02 AMD -> ${q.json.expectedOut} (min ${q.json.minimumOut}, fee ${q.json.relayerFee})`);
const sw1 = await o.call("private_swap", { sell: "AMD", buy: "AMZN", amount: "0.02" });
must(sw1.ok && o.asked.length === 0, `small owner swap without a question: ${sw1.text}`);
console.log(`2b. owner swap 0.02 AMD -> ${sw1.json.received} without asking (proof ${sw1.json.proveMs} ms): ${sw1.json.explorer}`);
const sw2 = await o.call("private_swap", { sell: "AMD", buy: "AMZN", amount: "0.05" });
must(sw2.ok && o.asked.length === 1, `bigger owner swap after a yes: ${sw2.text}`);
console.log(`2c. owner swap 0.05 AMD -> ${sw2.json.received} after the human said yes: ${sw2.json.explorer}`);
yes = false;
const sw3 = await o.call("private_swap", { sell: "AMD", buy: "AMZN", amount: "0.05" });
must(!sw3.ok && /not approved/.test(sw3.text) && o.asked.length === 2, `declined swap sends nothing: ${sw3.text}`);
console.log("2d. declined swap: nothing sent");
const sw4 = await o.call("private_swap", { sell: "AMD", buy: "AMZN", amount: "0.02" });
must(!sw4.ok && /not approved/.test(sw4.text) && o.asked.length === 3, `under the per-swap size but over the 24-hour auto total: asks: ${sw4.text}`);
console.log("2e. a second small swap past the 24-hour auto-approve total asked first (declined: nothing sent)");
await o.client.close();

// 3. issue + fund agent 0 (owner's terminal)
const cli = (...args: string[]) =>
  execFileSync("npx", ["tsx", "src/cli.ts", ...args], { cwd: APP, env: { ...childEnv, SHORPROOF_MCP_CONFIG: ownerCfg }, stdio: ["ignore", "inherit", "inherit"] });
cli("issue-agent", "--index", "0", "--token", "AMD:0.02:0.002", "--token", "AMZN:0.02:0.002", "--pair", "AMD/AMZN", "--days", "7", "--swaps-per-day", "2", "--fund", "AMD:0.05", "--install");
console.log("3. issued agent 0 (AMD/AMZN, <= 0.02 a swap, 2 swaps a day) and funded it with 0.05 AMD");

// 4. agent mode
const a = await connect(agentCfg, () => true);
const pol = await a.call("get_policy");
must(pol.ok && pol.json.swapsPerDay === 2 && pol.json.swapsUsedToday === 0 && pol.json.pairs[0] === "AMD/AMZN", `policy: ${pol.text}`);
const ab = await a.call("get_private_balance");
must(ab.ok && ab.json.balances.some((b: { token: string; amount: string }) => b.token === "AMD" && b.amount === "0.05"), `agent sees 0.05 AMD: ${ab.text}`);
const big = await a.call("private_swap", { sell: "AMD", buy: "AMZN", amount: "0.03" });
must(!big.ok && /caps each sale/.test(big.text), `over the cap is refused: ${big.text}`);
const as1 = await a.call("private_swap", { sell: "AMD", buy: "AMZN", amount: "0.02" });
must(as1.ok, `agent swap 1: ${as1.text}`);
const as2 = await a.call("private_swap", { sell: "AMD", buy: "AMZN", amount: "0.02" });
must(as2.ok, `agent swap 2: ${as2.text}`);
const as3 = await a.call("private_swap", { sell: "AMD", buy: "AMZN", amount: "0.005" });
must(!as3.ok && /today's swaps are used/.test(as3.text), `third swap refused by tickets: ${as3.text}`);
const nfl = await a.call("private_swap", { sell: "AMD", buy: "NFLX", amount: "0.001" });
must(!nfl.ok, `pair outside the policy refused: ${nfl.text}`);
must(a.asked.length === 0, "agent mode never asked (policy bounds it)");
console.log(`4. agent: 2 swaps (${as1.json.received}, ${as2.json.received}); over-cap, out-of-pair and third-of-the-day swaps refused`);
await a.client.close();

// 5. revoke
cli("revoke-agent", "--index", "0");
let refunded = true;
try {
  cli("fund-agent", "--index", "0", "--fund", "AMD:0.01");
} catch {
  refunded = false;
}
must(!refunded, "a revoked agent can't be funded again");
const o2 = await connect(ownerCfg, () => false);
const bal = await o2.call("get_private_balance");
must(bal.ok, bal.text);
console.log(`5. revoked; owner private balance: ${bal.json.balances.map((b: { token: string; amount: string }) => `${b.amount} ${b.token}`).join(", ")}`);
await o2.client.close();
console.log("e2e on the fork: all steps passed");
