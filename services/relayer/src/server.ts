/**
 * Shorproof relayer (testnet). POST /relay with a joinsplit, or POST /swap with a swap (Pool v2);
 * the relayer checks its fee policy, simulates the exact `Pool.transact` / `Pool.swap` call
 * (which runs the on-chain ZK verifier), and only then broadcasts from its own key. Your wallet
 * never appears in the spending transaction. Bodies may name a `pool` from `/info.pools`.
 *
 * Batch auctions (Pool v3, when RELAYER_SOLVER_SEED is set): POST /order places an order whose
 * opening is sealed to `/info.solver.kemPublicKey`; the solver (src/solver.ts) settles each batch
 * after its window. POST /cancel relays an owner's unpriced settlement.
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
import { BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, decodeEventLog, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { robinhoodTestnet } from "@shorproof/chain";
import {
  type BatchRelayTransaction,
  type OrderRelayResult,
  type OrderRelayTransaction,
  RELAY_LIMITS,
  RelayError,
  type RelayResult,
  type RelayTransaction,
  type RelayerInfo,
  type SwapRelayTransaction,
  type Hex,
  batchPoolAbi,
  bytesToHex,
  hexToBytes,
  kemKeyPairFromSeed,
  openSealedOrder,
  parseBatchRelayTransaction,
  parseOrderRelayRequest,
  parseRelayTransaction,
  parseRequestPool,
  parseSwapRelayTransaction,
  poolAbi,
  quoteExactIn,
} from "@shorproof/sdk";
import { loadConfig } from "./config";
import { checkCancelPolicy, checkOrderPolicy, checkPolicy, checkSwapPolicy, selectBatchPool, selectPool } from "./policy";
import { BbBatchProver } from "./prover";
import { type SolverChain, Solver } from "./solver";
import { FileOrderStore } from "./store";

const VERSION = "0.3.0";
const envFile = join(dirname(fileURLToPath(import.meta.url)), "../../../.env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const cfg = loadConfig(process.env);
const account = privateKeyToAccount(cfg.privateKey);
const transport = http(cfg.rpcUrl);
const pub = createPublicClient({ chain: robinhoodTestnet, transport });
const wallet = createWalletClient({ account, chain: robinhoodTestnet, transport });
const kem = cfg.solver ? kemKeyPairFromSeed(cfg.solver.kemSeed) : null;
const store = cfg.solver ? new FileOrderStore(cfg.solver.dataDir) : null;

const info: RelayerInfo = {
  version: VERSION,
  chainId: cfg.chainId,
  pool: cfg.pool,
  pools: cfg.pools,
  relayer: account.address,
  minFees: Object.fromEntries(Object.entries(cfg.minFees).map(([k, v]) => [k, v.toString()])),
  defaultMinFee: cfg.defaultMinFee.toString(),
  minDeadlineSeconds: cfg.minDeadlineSeconds,
  ...(cfg.solver && kem ? { solver: { kemPublicKey: bytesToHex(kem.publicKey), pools: cfg.solver.pools } } : {}),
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

type Submission =
  | { pool: Hex; kind: "transact"; tx: RelayTransaction }
  | { pool: Hex; kind: "swap"; tx: SwapRelayTransaction }
  | { pool: Hex; kind: "order"; tx: OrderRelayTransaction }
  | { pool: Hex; kind: "settle"; tx: BatchRelayTransaction };

async function submit(s: Submission): Promise<RelayResult> {
  if (s.kind === "transact" || s.kind === "swap") {
    const token = s.kind === "transact" ? s.tx.token : s.tx.tokenIn;
    const { isListed } = await readAsset(s.pool, token);
    if (!isListed) throw new RelayError(422, "token is not listed in the pool");
  }
  const balance = await pub.getBalance({ address: account.address });
  if (balance < cfg.minEthBalanceWei) throw new RelayError(503, "relayer is out of gas funds");

  // Simulate the exact call (this runs the on-chain verifier); broadcast only what simulated.
  let broadcast: () => Promise<Hex>;
  try {
    if (s.kind === "transact") {
      const { request } = await pub.simulateContract({ address: s.pool, abi: poolAbi, functionName: "transact", args: [s.tx], account });
      broadcast = () => wallet.writeContract(request);
    } else if (s.kind === "swap") {
      const { request } = await pub.simulateContract({ address: s.pool, abi: poolAbi, functionName: "swap", args: [s.tx], account });
      broadcast = () => wallet.writeContract(request);
    } else if (s.kind === "order") {
      const { request } = await pub.simulateContract({ address: s.pool, abi: batchPoolAbi, functionName: "placeOrder", args: [s.tx], account });
      broadcast = () => wallet.writeContract(request);
    } else {
      // viem types `outputs` as a 16-tuple; parseBatchRelayTransaction and the solver guarantee 16 items.
      const { request } = await pub.simulateContract({ address: s.pool, abi: batchPoolAbi, functionName: "settle", args: [s.tx as never], account });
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

/** Where the order of a placing transaction landed (its OrderPlaced event). */
async function orderPlacedIn(pool: Hex, txHash: Hex): Promise<{ batchKey: Hex; slot: number; window: bigint } | "pending" | null> {
  let receipt;
  try {
    receipt = await pub.getTransactionReceipt({ hash: txHash });
  } catch {
    return "pending";
  }
  if (receipt.status !== "success") return null;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== pool) continue;
    try {
      const ev = decodeEventLog({ abi: batchPoolAbi, data: log.data, topics: log.topics, eventName: "OrderPlaced" });
      return { batchKey: ev.args.batchKey, slot: Number(ev.args.order.slot), window: ev.args.order.window };
    } catch {
      // another event of the pool
    }
  }
  return null;
}

async function placeOrder(pool: Hex, tx: OrderRelayTransaction, sealedOpening: Hex): Promise<OrderRelayResult> {
  const res = await submit({ pool, kind: "order", tx });
  if (res.status === "reverted") return res;
  const placed = res.status === "success" ? await orderPlacedIn(pool, res.txHash) : null;
  store!.add({
    pool,
    tokenA: tx.tokenA,
    tokenB: tx.tokenB,
    route: tx.route,
    commitment: `0x${tx.orderCommitment.toString(16)}`,
    sealed: sealedOpening,
    txHash: res.txHash,
    ...(placed && placed !== "pending" ? { batchKey: placed.batchKey, slot: placed.slot, window: placed.window.toString() } : {}),
  });
  return placed && placed !== "pending" ? { ...res, batchKey: placed.batchKey, slot: placed.slot, window: placed.window.toString() } : res;
}

const SWAP_ADAPTER = `0x${Buffer.from("SWAP_ADAPTER").toString("hex").padEnd(64, "0")}` as Hex;
const registryAbi = [
  { type: "function", name: "verifier", stateMutability: "view", inputs: [{ name: "id", type: "bytes32" }], outputs: [{ name: "", type: "address" }] },
] as const;
const batchAdapterAbi = [
  { type: "function", name: "roundTripFeeBps", stateMutability: "view", inputs: [{ name: "route", type: "bytes" }], outputs: [{ name: "", type: "uint256" }] },
] as const;

const solverChain: SolverChain = {
  now: async () => (await pub.getBlock({ blockTag: "latest" })).timestamp,
  batch: async (pool, key) => {
    const [count, open, settled] = await pub.readContract({ address: pool, abi: batchPoolAbi, functionName: "batches", args: [key] });
    return { count: Number(count), open: Number(open), settled };
  },
  orderAt: (pool, key, slot) => pub.readContract({ address: pool, abi: batchPoolAbi, functionName: "orderAt", args: [key, BigInt(slot)] }),
  roundTripFeeBps: async (pool, route) => {
    const registry = await pub.readContract({ address: pool, abi: batchPoolAbi, functionName: "registry" });
    const adapter = await pub.readContract({ address: registry, abi: registryAbi, functionName: "verifier", args: [SWAP_ADAPTER] });
    return pub.readContract({ address: adapter, abi: batchAdapterAbi, functionName: "roundTripFeeBps", args: [route] });
  },
  quote: (route, tokenIn, amountIn) => quoteExactIn(pub, cfg.solver!.quoter, route, tokenIn, amountIn),
  orderPlacedIn,
  settle: (pool, tx) => enqueue(() => submit({ pool, kind: "settle", tx })),
};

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
    if (req.method === "POST" && (path === "/order" || path === "/cancel")) {
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        if (e instanceof RelayError) throw e;
        throw new RelayError(400, "invalid JSON");
      }
      const pool = selectBatchPool(parseRequestPool(body), cfg);
      const now = Math.floor(Date.now() / 1000);
      if (path === "/order") {
        const { tx, sealedOpening } = parseOrderRelayRequest(body);
        const opening = openSealedOrder(kem!.secretKey, hexToBytes(sealedOpening), tx.orderCommitment);
        if (!opening) throw new RelayError(422, "sealedOpening doesn't open to this order with the solver's key");
        checkOrderPolicy(tx, opening, cfg, now);
        return send(res, 200, await enqueue(() => placeOrder(pool, tx, sealedOpening)));
      }
      const tx = parseBatchRelayTransaction(body);
      checkCancelPolicy(tx, cfg, now);
      return send(res, 200, await enqueue(() => submit({ pool, kind: "settle", tx })));
    }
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

if (cfg.solver && kem && store) {
  const solver = new Solver(
    { chainId: BigInt(cfg.chainId), relayer: account.address.toLowerCase() as Hex, kemSecretKey: kem.secretKey, settleDelaySeconds: cfg.solver.settleDelaySeconds },
    store,
    solverChain,
    new BbBatchProver(cfg.solver.batchCircuit),
  );
  console.log(`batch solver on for ${cfg.solver.pools.join(",")}, every ${cfg.solver.tickSeconds}s`);
  setInterval(() => void solver.tick().catch((e) => console.log(`solver pass failed: ${e instanceof Error ? e.message.slice(0, 200) : "unknown"}`)), cfg.solver.tickSeconds * 1000);
}
