/**
 * Shorproof relayer (testnet). POST /relay with a joinsplit, or POST /swap with a swap (Pool v2);
 * the relayer checks its fee policy, simulates the exact `Pool.transact` / `Pool.swap` call
 * (which runs the on-chain ZK verifier), and only then broadcasts from its own key. Your wallet
 * never appears in the spending transaction. Bodies may name a `pool` from `/info.pools`.
 *
 * Privacy: this process never logs IPs, request bodies, recipients or nullifiers. It logs
 * only tx hashes and outcomes. Rate limiting is global (a bounded queue), not per-IP.
 *
 *   pnpm --filter @shorproof/relayer start      (reads the repo-root .env)
 */
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { robinhoodTestnet } from "@shorproof/chain";
import {
  RELAY_LIMITS,
  RelayError,
  type RelayResult,
  type RelayTransaction,
  type RelayerInfo,
  type SwapRelayTransaction,
  type Hex,
  parseRelayTransaction,
  parseRequestPool,
  parseSwapRelayTransaction,
  poolAbi,
} from "@shorproof/sdk";
import { loadConfig } from "./config";
import { checkPolicy, checkSwapPolicy, selectPool } from "./policy";

const VERSION = "0.2.0";
const envFile = join(dirname(fileURLToPath(import.meta.url)), "../../../.env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const cfg = loadConfig(process.env);
const account = privateKeyToAccount(cfg.privateKey);
const transport = http(cfg.rpcUrl);
const pub = createPublicClient({ chain: robinhoodTestnet, transport });
const wallet = createWalletClient({ account, chain: robinhoodTestnet, transport });

const info: RelayerInfo = {
  version: VERSION,
  chainId: cfg.chainId,
  pool: cfg.pool,
  pools: cfg.pools,
  relayer: account.address,
  minFees: Object.fromEntries(Object.entries(cfg.minFees).map(([k, v]) => [k, v.toString()])),
  defaultMinFee: cfg.defaultMinFee.toString(),
  minDeadlineSeconds: cfg.minDeadlineSeconds,
};

// One submission at a time keeps nonces simple; the queue bound is the global rate limit.
let chain: Promise<unknown> = Promise.resolve();
let queued = 0;
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  if (queued >= cfg.maxQueued) throw new RelayError(503, "relayer busy, retry shortly");
  queued++;
  const p = chain.then(fn).finally(() => queued--);
  chain = p.catch(() => undefined);
  return p;
}

function revertReason(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.data?.errorName ?? r.reason ?? "reverted";
    return e.shortMessage;
  }
  return "simulation failed";
}

type Submission = { pool: Hex; kind: "transact"; tx: RelayTransaction } | { pool: Hex; kind: "swap"; tx: SwapRelayTransaction };

async function submit(s: Submission): Promise<RelayResult> {
  const token = s.kind === "transact" ? s.tx.token : s.tx.tokenIn;
  const { isListed } = await readAsset(s.pool, token);
  if (!isListed) throw new RelayError(422, "token is not listed in the pool");
  const balance = await pub.getBalance({ address: account.address });
  if (balance < cfg.minEthBalanceWei) throw new RelayError(503, "relayer is out of gas funds");

  // Simulate the exact call (this runs the on-chain verifier); broadcast only what simulated.
  let broadcast: () => Promise<Hex>;
  try {
    if (s.kind === "transact") {
      const { request } = await pub.simulateContract({ address: s.pool, abi: poolAbi, functionName: "transact", args: [s.tx], account });
      broadcast = () => wallet.writeContract(request);
    } else {
      const { request } = await pub.simulateContract({ address: s.pool, abi: poolAbi, functionName: "swap", args: [s.tx], account });
      broadcast = () => wallet.writeContract(request);
    }
  } catch (e) {
    throw new RelayError(422, `simulation reverted: ${revertReason(e)}`);
  }
  let txHash: Hex;
  try {
    txHash = await broadcast();
  } catch (e) {
    // e.g. out of gas funds or a nonce race: the user's proof is fine, so say so and let them retry.
    console.log(`broadcast failed: ${e instanceof BaseError ? e.shortMessage : "unknown"}`);
    throw new RelayError(503, `relayer couldn't broadcast (${e instanceof BaseError ? e.shortMessage : "unknown error"}); retry later`);
  }
  try {
    const r = await pub.waitForTransactionReceipt({ hash: txHash, timeout: 60_000 });
    console.log(`relayed ${txHash} ${r.status} gas=${r.gasUsed}`);
    return { txHash, status: r.status, gasUsed: r.gasUsed.toString(), blockNumber: r.blockNumber.toString() };
  } catch {
    console.log(`relayed ${txHash} pending`);
    return { txHash, status: "pending" };
  }
}

async function readAsset(pool: Hex, token: Hex): Promise<{ isListed: boolean }> {
  const [listed] = await pub.readContract({ address: pool, abi: poolAbi, functionName: "assets", args: [token] });
  return { isListed: listed };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > RELAY_LIMITS.maxBodyBytes) {
        reject(new RelayError(413, "body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": cfg.allowedOrigin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  try {
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "OPTIONS") return send(res, 204, {});
    if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true });
    if (req.method === "GET" && path === "/info") return send(res, 200, info);
    if (req.method === "POST" && (path === "/relay" || path === "/swap")) {
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        if (e instanceof RelayError) throw e;
        throw new RelayError(400, "invalid JSON");
      }
      const pool = selectPool(parseRequestPool(body), cfg);
      const now = Math.floor(Date.now() / 1000);
      let s: Submission;
      if (path === "/relay") {
        const tx = parseRelayTransaction(body);
        checkPolicy(tx, cfg, account.address, now);
        s = { pool, kind: "transact", tx };
      } else {
        const tx = parseSwapRelayTransaction(body);
        checkSwapPolicy(tx, cfg, account.address, now);
        s = { pool, kind: "swap", tx };
      }
      return send(res, 200, await enqueue(() => submit(s)));
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    if (e instanceof RelayError) return send(res, e.status, { error: e.message });
    console.error("internal error:", e instanceof Error ? e.message : "unknown");
    send(res, 500, { error: "internal error" });
  }
});

server.listen(cfg.port, () => {
  console.log(`shorproof relayer ${VERSION} on :${cfg.port} | chain ${cfg.chainId} | pools ${cfg.pools.join(",")} | relayer ${account.address}`);
});
