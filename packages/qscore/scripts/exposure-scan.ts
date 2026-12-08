/**
 * Quantum Exposure Report, step 1: find who holds Robinhood Stock Tokens on Robinhood Chain mainnet.
 *
 *   pnpm --filter @shorproof/qscore exposure:scan
 *
 * There is no holder index we can use (the mainnet Blockscout API sits behind a bot challenge), so this
 * reads Transfer logs straight from the RPC, which allows 100k blocks and 10k logs per query. It walks
 * backwards from the head, PARALLEL ranges at a time, splitting any range that hits the log limit, and
 * reads the current balance of every new (token, address) pair through Multicall3. A token drops out of
 * the log query once the holders found account for COVERAGE of its supply; the scan stops when every
 * priced token is covered or it reaches block 0. The report states the coverage reached.
 *
 * Resumable: state lives in .data/exposure/holders.json (gitignored); a rerun continues where it stopped.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, custom, type Address, type PublicClient } from "viem";
import { STOCK_TOKENS, robinhood, stockTokenAbi } from "@shorproof/chain";
import { EXPOSURE_DIR as OUT, coverage, lockExposureDir, type HoldersState } from "./exposure-lib";

const RPC = process.env.ROBINHOOD_RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ZERO = "0x0000000000000000000000000000000000000000";
const MAX_SPAN = 100_000;
const TARGET_LOGS = 6_000; // per range; the RPC refuses more than 10k
const PARALLEL = Number(process.env.EXPOSURE_PARALLEL ?? "3"); // max requests in flight; drops on 429s
const COVERAGE = Number(process.env.EXPOSURE_COVERAGE ?? "0.99");
const STATE = join(OUT, "holders.json");

const tokens = STOCK_TOKENS.map((t) => t.address.toLowerCase());
const priced = STOCK_TOKENS.map((t) => t.feed !== null);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (msg: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${msg}`);

// One limiter for every request to the public RPC: at most `cap` in flight. A 429 lowers the cap and
// pauses everyone; the cap creeps back up after a run of successes.
let cap = PARALLEL;
let inflight = 0;
let okStreak = 0;
let strikes = 0;
let pauseUntil = 0;
let rateLimited = 0;
const waiters: (() => void)[] = [];
async function acquire(): Promise<void> {
  for (;;) {
    const wait = pauseUntil - Date.now();
    if (wait > 0) await sleep(wait);
    else if (inflight >= cap) await new Promise<void>((r) => waiters.push(r));
    else break;
  }
  inflight++;
}
function release(): void {
  inflight--;
  waiters.shift()?.();
}

let rpcId = 0;
async function rawRpc<T>(method: string, params: unknown[]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    await acquire();
    let res: Response;
    let body: string;
    try {
      res = await fetch(RPC, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
        signal: AbortSignal.timeout(120_000),
      });
      body = await res.text();
    } catch (e) {
      // Network failures (offline, DNS, connect timeouts) are waited out however long they last:
      // a dropped connection shouldn't kill a scan that's hours in. Progress is saved every 30 s anyway.
      release();
      if (attempt === 3 || attempt % 30 === 29) log(`network down? retrying ${method}: ${(e as Error).message.slice(0, 80)}`);
      await sleep(Math.min(60_000, 1_000 * 2 ** attempt));
      continue;
    }
    release();
    if (res.status === 429) {
      rateLimited++;
      strikes++;
      okStreak = 0;
      cap = Math.max(1, cap - 1);
      pauseUntil = Math.max(pauseUntil, Date.now() + Math.min(120_000, 5_000 * strikes));
      attempt--; // rate limits are waited out, not counted as failures
      continue;
    }
    strikes = 0;
    if (++okStreak >= 40 && cap < PARALLEL) {
      cap++;
      okStreak = 0;
    }
    const j = JSON.parse(body) as { result?: T; error?: { message: string } };
    if (j.error) throw new Error(j.error.message);
    return j.result as T;
  }
}

const client = createPublicClient({
  chain: robinhood,
  transport: custom({ request: ({ method, params }) => rawRpc(method, (params as unknown[]) ?? []) }),
}) as PublicClient;

type Log = { address: string; topics: string[] };
const tooMany = (e: unknown) => /exceeds limit|too many|response size|more than/i.test(String((e as Error).message));

/** Logs for [from, to]; halves the range (recursively, in parallel) whenever the RPC's log limit is hit. */
async function getLogs(addresses: string[], from: number, to: number, s: HoldersState): Promise<Log[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      s.requests++;
      return await rawRpc<Log[]>("eth_getLogs", [
        { address: addresses, fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16), topics: [TRANSFER] },
      ]);
    } catch (e) {
      if (tooMany(e) && to > from) {
        const mid = from + Math.floor((to - from) / 2);
        const [a, b] = await Promise.all([getLogs(addresses, from, mid, s), getLogs(addresses, mid + 1, to, s)]);
        return a.concat(b);
      }
      if (attempt >= 8) throw e;
      const wait = Math.min(60_000, 1_000 * 2 ** attempt);
      log(`retry logs ${from}-${to} in ${wait / 1000}s: ${(e as Error).message.slice(0, 120)}`);
      await sleep(wait);
    }
  }
}

async function readBalances(pairs: [number, string][]): Promise<bigint[]> {
  const chunks: [number, string][][] = [];
  for (let i = 0; i < pairs.length; i += 500) chunks.push(pairs.slice(i, i + 500));
  const out: bigint[][] = new Array(chunks.length);
  for (let c = 0; c < chunks.length; c += 8) {
    await Promise.all(
      chunks.slice(c, c + 8).map(async (slice, j) => {
        for (let attempt = 0; ; attempt++) {
          try {
            const res = await client.multicall({
              contracts: slice.map(([t, a]) => ({ address: STOCK_TOKENS[t]!.address, abi: stockTokenAbi, functionName: "balanceOf", args: [a as Address] }) as const),
              allowFailure: true,
              batchSize: 0, // one eth_call per 500 balances (viem's default splits calldata into 1 KB chunks)
            });
            out[c + j] = res.map((r) => (r.status === "success" ? (r.result as bigint) : 0n));
            return;
          } catch (e) {
            if (attempt >= 6) throw e;
            await sleep(Math.min(60_000, 2_000 * 2 ** attempt));
          }
        }
      }),
    );
  }
  return out.flat();
}

function load(head: number, supply: bigint[]): HoldersState {
  if (existsSync(STATE)) {
    const s = JSON.parse(readFileSync(STATE, "utf8")) as HoldersState;
    if (s.tokens.join() !== tokens.join()) throw new Error("token list changed since the last scan; move .data/exposure aside and start over");
    return s;
  }
  return { tokens, startBlock: head, cursor: head, supply: supply.map(String), balances: {}, logs: 0, requests: 0, done: false, updatedAt: "" };
}

function save(s: HoldersState): void {
  mkdirSync(OUT, { recursive: true });
  s.updatedAt = new Date().toISOString();
  writeFileSync(STATE + ".tmp", JSON.stringify(s));
  renameSync(STATE + ".tmp", STATE);
}

const totalSupplyAbi = [{ type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }] as const;

async function main() {
  lockExposureDir();
  const head = Number(await client.getBlockNumber());
  const supply = existsSync(STATE)
    ? []
    : (
        await client.multicall({
          contracts: STOCK_TOKENS.map((t) => ({ address: t.address, abi: totalSupplyAbi, functionName: "totalSupply" }) as const),
          allowFailure: true,
        })
      ).map((r) => (r.status === "success" ? (r.result as bigint) : 0n));
  const s = load(head, supply);
  if (s.done) return log("scan already finished; delete .data/exposure/holders.json to start over");
  log(`scanning back from block ${s.cursor}, up to ${PARALLEL} requests at a time, until each priced token is ${COVERAGE * 100}% covered`);

  let span = 20_000;
  let lastSave = Date.now();
  const started = Date.now();
  const startCursor = s.cursor;
  while (s.cursor > 0) {
    const cov = coverage(s);
    const open = tokens.filter((_, i) => priced[i] && BigInt(s.supply[i]!) > 0n && cov[i]! < COVERAGE);
    if (open.length === 0) break;

    // PARALLEL consecutive ranges below the cursor.
    const ranges: [number, number][] = [];
    let to = s.cursor;
    for (let k = 0; k < 4 && to >= 0; k++) {
      const from = Math.max(0, to - span + 1);
      ranges.push([from, to]);
      to = from - 1;
    }
    const results = await Promise.all(ranges.map(([f, t]) => getLogs(open, f, t, s)));
    const logs = results.flat();

    // New (token, holder) pairs, then their current balances.
    const fresh = new Map<string, [number, string]>();
    for (const l of logs) {
      const t = tokens.indexOf(l.address.toLowerCase());
      if (t < 0 || l.topics.length < 3) continue;
      for (const topic of [l.topics[1]!, l.topics[2]!]) {
        const a = "0x" + topic.slice(26);
        const k = `${t}:${a}`;
        if (a !== ZERO && !(k in s.balances) && !fresh.has(k)) fresh.set(k, [t, a]);
      }
    }
    const pairs = [...fresh.values()];
    const bals = await readBalances(pairs);
    pairs.forEach(([t, a], i) => (s.balances[`${t}:${a}`] = bals[i]!.toString()));
    s.logs += logs.length;
    s.cursor = ranges[ranges.length - 1]![0] - 1;

    // Aim each range at TARGET_LOGS.
    const perRange = logs.length / ranges.length;
    span = Math.max(500, Math.min(MAX_SPAN, Math.round(span * (perRange > 0 ? Math.min(2, TARGET_LOGS / perRange) : 2))));

    if (Date.now() - lastSave > 30_000) {
      save(s);
      lastSave = Date.now();
      const c = coverage(s);
      const pc = c.filter((_, i) => priced[i] && BigInt(s.supply[i]!) > 0n).sort((a, b) => a - b);
      const done = startCursor - s.cursor;
      const eta = done > 0 ? ((Date.now() - started) / done) * Math.max(0, s.cursor) : 0;
      log(
        `block ${s.cursor}  transfers ${s.logs}  pairs ${Object.keys(s.balances).length}  open tokens ${open.length}/${pc.length}  coverage min ${(pc[0]! * 100).toFixed(1)}% median ${(pc[Math.floor(pc.length / 2)]! * 100).toFixed(1)}%  span ${span}  cap ${cap}  429s ${rateLimited}  worst-case ETA ${(eta / 3_600_000).toFixed(1)}h`,
      );
    }
  }
  s.done = true;
  save(s);
  log(`finished at block ${s.cursor}: ${s.logs} transfers read, ${Object.keys(s.balances).length} (token, holder) pairs`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
