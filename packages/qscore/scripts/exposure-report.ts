/**
 * Quantum Exposure Report, step 2: how much Stock Token value on Robinhood Chain sits behind exposed keys.
 *
 *   pnpm --filter @shorproof/qscore exposure:report      (after exposure:scan has finished)
 *
 * For every holder found by the scan with at least MIN_USD of priced stock tokens:
 *   - contract (has code)         → excluded from the key-exposure share, reported separately
 *   - keyless (zero/burn/system)  → excluded
 *   - EOA (incl. EIP-7702)        → "exposed" if it has sent a transaction on Robinhood Chain, Ethereum,
 *                                   Arbitrum One or Base (nonce > 0), otherwise "not observed"
 * Values are share-adjusted (uiMultiplier) and priced with Robinhood Chain's Chainlink feeds.
 *
 * Output: .data/exposure/report.json and report.md. Aggregates only; no holder addresses are published
 * (contract holders are listed in report.json for labelling, never individual wallets).
 * Account checks are cached in .data/exposure/accounts.json, so a rerun resumes.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, http, parseAbi, type Address, type PublicClient } from "viem";
import { MAX_EQUITY_FEED_AGE_SECONDS, STOCK_TOKENS, chainlinkAggregatorAbi, robinhood, stockTokenAbi } from "@shorproof/chain";
import { accountKind, exposureStatus, formatUsd, isKeylessAddress, type AccountKind, type ChainNonce, type ExposureStatus } from "../src/classify";
import { EXPOSURE_DIR as OUT, coverage, type HoldersState } from "./exposure-lib";

const MIN_USD = Number(process.env.EXPOSURE_MIN_USD ?? "1");
const CHUNK = 400;

const RH_RPC = process.env.ROBINHOOD_RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com";
const rh = createPublicClient({ chain: robinhood, transport: http(RH_RPC, { timeout: 60_000, retryCount: 3, retryDelay: 2_000 }) }) as PublicClient;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (msg: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${msg}`);

/**
 * Deployless read of code size and first 3 code bytes for many addresses in one eth_call, so the
 * contract/EOA/EIP-7702 split costs one call per CHUNK instead of one per holder. Creation bytecode of:
 *
 *   contract CodeInfo {  // solc 0.8.28, optimizer 200 runs, evm cancun
 *     function info(address[] calldata accounts) external view returns (uint256[] memory sizes, bytes3[] memory heads) {
 *       sizes = new uint256[](accounts.length); heads = new bytes3[](accounts.length);
 *       for (uint256 i; i < accounts.length; ++i) {
 *         address a = accounts[i]; uint256 size; bytes32 word;
 *         assembly { size := extcodesize(a) let p := mload(0x40) mstore(p, 0) extcodecopy(a, p, 0, 3) word := mload(p) }
 *         sizes[i] = size; heads[i] = bytes3(word);
 *       }
 *     }
 *   }
 */
const CODE_INFO =
  "0x6080604052348015600e575f5ffd5b506103148061001c5f395ff3fe608060405234801561000f575f5ffd5b5060043610610029575f3560e01c8063514df4541461002d575b5f5ffd5b61004061003b36600461018e565b610057565b60405161004e9291906101ff565b60405180910390f35b6060808267ffffffffffffffff81111561007357610073610289565b60405190808252806020026020018201604052801561009c578160200160208202803683370190505b5091508267ffffffffffffffff8111156100b8576100b8610289565b6040519080825280602002602001820160405280156100e1578160200160208202803683370190505b5090505f5b83811015610186575f8585838181106101015761010161029d565b905060200201602081019061011691906102b1565b90505f5f823b91506040515f815260035f82863c8051915050818685815181106101425761014261029d565b602002602001018181525050808585815181106101615761016161029d565b6001600160e81b031992909216602092830291909101909101525050506001016100e6565b509250929050565b5f5f6020838503121561019f575f5ffd5b823567ffffffffffffffff8111156101b5575f5ffd5b8301601f810185136101c5575f5ffd5b803567ffffffffffffffff8111156101db575f5ffd5b8560208260051b84010111156101ef575f5ffd5b6020919091019590945092505050565b604080825283519082018190525f9060208501906060840190835b8181101561023857835183526020938401939092019160010161021a565b5050838103602080860191909152855180835291810192508501905f5b8181101561027d5782516001600160e81b031916845260209384019390920191600101610255565b50919695505050505050565b634e487b7160e01b5f52604160045260245ffd5b634e487b7160e01b5f52603260045260245ffd5b5f602082840312156102c1575f5ffd5b81356001600160a01b03811681146102d7575f5ffd5b939250505056fea2646970667358221220f475a5562905242020edb48fd83c7682afe851b0930316c3ac1252c613000a8064736f6c634300081c0033" as const;
const codeInfoAbi = parseAbi(["function info(address[] accounts) view returns (uint256[] sizes, bytes3[] heads)"]);

/**
 * Raw JSON-RPC batches, paced per endpoint. Public RPCs count every call inside a batch: Robinhood Chain's
 * answers 429 above roughly 20 calls a second from one address, Base's rejects items in large batches.
 * A 429 or network error slows the endpoint down and moves it to its next URL, if it has more than one;
 * a run of successes speeds it back up to its floor.
 */
interface Endpoint {
  name: string;
  chainId: number;
  urls: string[];
  url: number; // index into urls
  batch: number;
  floorMs: number; // minimum gap between batch starts
  gapMs: number;
  next: number;
  streak: number;
  /** Robinhood Chain must answer for every holder; other chains give up after a few rounds (→ "unknown"). */
  required: boolean;
}
const ep = (name: string, chainId: number, urls: string[], batch: number, floorMs: number, required = false): Endpoint =>
  ({ name, chainId, urls, url: 0, batch, floorMs, gapMs: floorMs, next: 0, streak: 0, required });
const urls = (env: string | undefined, ...fallbacks: string[]) => (env ? [env] : fallbacks);
const RH = ep("Robinhood Chain", 4663, [RH_RPC], 20, 1_000, true);
const OTHERS = [
  // Public Ethereum RPCs that accept 50-call batches (checked 2026-12-09; publicnode had started refusing connections).
  ep("Ethereum", 1, urls(process.env.ETHEREUM_RPC_URL, "https://eth-mainnet.public.blastapi.io", "https://1rpc.io/eth", "https://ethereum-rpc.publicnode.com"), 50, 600),
  ep("Arbitrum One", 42161, urls(process.env.ARBITRUM_RPC_URL, "https://arb1.arbitrum.io/rpc"), 40, 600),
  ep("Base", 8453, urls(process.env.BASE_RPC_URL, "https://mainnet.base.org"), 10, 400),
];

async function slot(e: Endpoint): Promise<void> {
  const wait = e.next - Date.now();
  if (wait > 0) await sleep(wait);
  e.next = Math.max(Date.now(), e.next) + e.gapMs;
}
function backoff(e: Endpoint, ms: number, rotate = false): void {
  if (rotate && e.urls.length > 1) e.url = (e.url + 1) % e.urls.length;
  e.gapMs = Math.min(e.floorMs * 4, Math.round(e.gapMs * 1.5));
  e.streak = 0;
  e.next = Date.now() + ms;
}
function success(e: Endpoint): void {
  if (++e.streak >= 30) {
    e.gapMs = Math.max(e.floorMs, Math.round(e.gapMs * 0.9));
    e.streak = 0;
  }
}

/** One batch; each call's result, or null where that call failed. Whole-batch failures return all nulls. */
async function post(e: Endpoint, calls: { method: string; params: unknown[] }[]): Promise<(unknown | null)[]> {
  await slot(e);
  try {
    const res = await fetch(e.urls[e.url]!, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(calls.map((c, id) => ({ jsonrpc: "2.0", id, ...c }))),
      signal: AbortSignal.timeout(60_000),
    });
    const body = (await res.json().catch(() => null)) as { id?: number; result?: unknown; error?: unknown }[] | null;
    if (res.status === 429 || !Array.isArray(body)) {
      backoff(e, res.status === 429 ? 5_000 : 2_000, true);
      return calls.map(() => null);
    }
    const out: (unknown | null)[] = calls.map(() => null);
    for (const r of body) if (typeof r.id === "number" && r.error === undefined && r.result != null) out[r.id] = r.result;
    if (out.some((x) => x === null)) backoff(e, 1_000);
    else success(e);
    return out;
  } catch {
    backoff(e, 5_000, true);
    return calls.map(() => null);
  }
}

/** Transaction counts for many addresses; null where the endpoint never answered. */
async function nonces(e: Endpoint, addrs: string[]): Promise<(number | null)[]> {
  const out: (number | null)[] = addrs.map(() => null);
  let pending = addrs.map((_, i) => i);
  for (let round = 0; pending.length > 0; round++) {
    // Other chains get three quick rounds; what's still missing is "unknown" and re-checked on the next run.
    if (!e.required && round >= 3) break;
    if (round > 0) {
      if (round % 10 === 3) log(`${e.name}: ${pending.length} nonce reads still failing, retrying`);
      await sleep(e.required ? Math.min(60_000, 2_000 * 2 ** Math.min(round, 5)) : 2_000 * round);
    }
    const failed: number[] = [];
    for (let k = 0; k < pending.length; k += e.batch) {
      const idx = pending.slice(k, k + e.batch);
      const res = await post(e, idx.map((i) => ({ method: "eth_getTransactionCount", params: [addrs[i], "latest"] })));
      idx.forEach((i, j) => (typeof res[j] === "string" ? (out[i] = Number(BigInt(res[j] as string))) : failed.push(i)));
    }
    pending = failed;
  }
  return out;
}

/** eoa / eoa-7702 / contract for many addresses, via the deployless CodeInfo call. */
async function kinds(addrs: string[]): Promise<AccountKind[]> {
  if (addrs.length === 0) return [];
  for (let attempt = 0; ; attempt++) {
    await slot(RH);
    try {
      const [sizes, heads] = await rh.readContract({ code: CODE_INFO, abi: codeInfoAbi, functionName: "info", args: [addrs as Address[]] });
      success(RH);
      return sizes.map((s, i) => accountKind(s === 0n ? "0x" : heads[i]));
    } catch (err) {
      backoff(RH, Math.min(60_000, 2_000 * 2 ** Math.min(attempt, 5)));
      if (attempt % 10 === 3) log(`code read failing, retrying: ${(err as Error).message.slice(0, 80)}`);
    }
  }
}

interface Account {
  status: ExposureStatus;
  kind: string;
  /** Chain where a sent transaction was first found (checks stop there), or null. */
  seenOn: string | null;
  /** Chains whose RPC failed; an account is only "not observed" when every chain answered. */
  unknown: string[];
}

/**
 * Code check and Robinhood Chain nonce for every address; other chains, in order, only for EOAs that
 * haven't sent a transaction on any chain checked so far.
 */
async function classifyMany(addrs: string[], kindsP: Promise<AccountKind[]>): Promise<Account[]> {
  const out: Account[] = new Array(addrs.length);
  const keyed = addrs.map((a, i) => ({ a, i })).filter(({ a, i }) => {
    if (!isKeylessAddress(a)) return true;
    out[i] = { status: "keyless", kind: "keyless", seenOn: null, unknown: [] };
    return false;
  });
  const k = await kindsP;
  const kindOf = new Map(keyed.map(({ i }, j) => [i, k[j]!]));
  const eoas = keyed.filter(({ i }) => {
    if (kindOf.get(i) !== "contract") return true;
    out[i] = { status: "contract", kind: "contract", seenOn: null, unknown: [] };
    return false;
  });
  const seen = new Map<number, ChainNonce[]>(eoas.map(({ i }) => [i, []]));
  let open = eoas;
  for (const e of [RH, ...OTHERS]) {
    if (open.length === 0) break;
    const n = await nonces(e, open.map(({ a }) => a));
    open.forEach(({ i }, j) => seen.get(i)!.push({ chainId: e.chainId, name: e.name, nonce: n[j]! }));
    open = open.filter((_, j) => (n[j] ?? 0) === 0);
  }
  for (const { a, i } of eoas) {
    const list = seen.get(i)!;
    const kind = kindOf.get(i)!;
    const status = exposureStatus(kind, list, a);
    out[i] = {
      status,
      kind,
      seenOn: list.find((x) => (x.nonce ?? 0) > 0)?.name ?? null,
      unknown: status === "exposed" ? [] : list.filter((x) => x.nonce === null).map((x) => x.name),
    };
  }
  return out;
}

const usd = (amount: bigint, decimals: number, answer: bigint, priceDecimals: number) =>
  Number((amount * answer * 100n) / 10n ** BigInt(decimals + priceDecimals)) / 100;

async function main() {
  const scan = JSON.parse(readFileSync(join(OUT, "holders.json"), "utf8")) as HoldersState;
  if (!scan.done) console.warn("warning: the holder scan has not finished; this report uses partial data");
  const cov = coverage(scan);

  // Prices and share multipliers, once per token.
  const pricedIdx = STOCK_TOKENS.map((t, i) => (t.feed ? i : -1)).filter((i) => i >= 0);
  const [mults, rounds] = await Promise.all([
    rh.multicall({ contracts: pricedIdx.map((i) => ({ address: STOCK_TOKENS[i]!.address, abi: stockTokenAbi, functionName: "uiMultiplier" }) as const), allowFailure: true }),
    rh.multicall({ contracts: pricedIdx.map((i) => ({ address: STOCK_TOKENS[i]!.feed!.address, abi: chainlinkAggregatorAbi, functionName: "latestRoundData" }) as const), allowFailure: true }),
  ]);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const price = new Map<number, { answer: bigint; decimals: number; mult: bigint }>();
  pricedIdx.forEach((i, j) => {
    const r = rounds[j]!;
    const m = mults[j]!;
    if (r.status !== "success" || m.status !== "success") return;
    const [, answer, , updatedAt] = r.result;
    if (answer <= 0n || now - updatedAt > BigInt(MAX_EQUITY_FEED_AGE_SECONDS)) return;
    price.set(i, { answer, decimals: STOCK_TOKENS[i]!.feed!.decimals, mult: m.result as bigint });
  });

  // Per-holder priced value, and per-token totals.
  const holderUsd = new Map<string, number>();
  const holderTokens = new Map<string, Map<number, number>>();
  const supplyUsd = new Map<number, number>();
  for (const [k, v] of Object.entries(scan.balances)) {
    const t = Number(k.slice(0, k.indexOf(":")));
    const a = k.slice(k.indexOf(":") + 1);
    const p = price.get(t);
    const raw = BigInt(v);
    if (!p || raw === 0n) continue;
    const shares = (raw * p.mult) / 10n ** 18n;
    const value = usd(shares, STOCK_TOKENS[t]!.decimals, p.answer, p.decimals);
    holderUsd.set(a, (holderUsd.get(a) ?? 0) + value);
    if (!holderTokens.has(a)) holderTokens.set(a, new Map());
    holderTokens.get(a)!.set(t, (holderTokens.get(a)!.get(t) ?? 0) + value);
  }
  for (const i of price.keys()) {
    const p = price.get(i)!;
    supplyUsd.set(i, usd((BigInt(scan.supply[i]!) * p.mult) / 10n ** 18n, STOCK_TOKENS[i]!.decimals, p.answer, p.decimals));
  }

  const holders = [...holderUsd.entries()].filter(([, v]) => v >= MIN_USD).sort((a, b) => b[1] - a[1]);
  console.log(`${holders.length} holders with ≥ ${formatUsd(MIN_USD)} of priced stock tokens; classifying…`);

  const cachePath = join(OUT, "accounts.json");
  const cache: Record<string, Account> = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, "utf8")) : {};
  const todo = holders.map(([a]) => a).filter((a) => !cache[a] || cache[a]!.unknown.length > 0);
  const chunks: string[][] = [];
  for (let i = 0; i < todo.length; i += CHUNK) chunks.push(todo.slice(i, i + CHUNK));
  const codeFor = (c: string[] | undefined) => kinds((c ?? []).filter((a) => !isKeylessAddress(a)));
  const started = Date.now();
  let nextKinds = codeFor(chunks[0]);
  for (let c = 0; c < chunks.length; c++) {
    const slice = chunks[c]!;
    const current = nextKinds;
    nextKinds = codeFor(chunks[c + 1]); // the next chunk's code read overlaps this chunk's nonce reads
    const res = await classifyMany(slice, current);
    slice.forEach((a, j) => (cache[a] = res[j]!));
    writeFileSync(cachePath + ".tmp", JSON.stringify(cache));
    renameSync(cachePath + ".tmp", cachePath);
    if (c % 10 === 0 || c === chunks.length - 1) {
      const done = Math.min((c + 1) * CHUNK, todo.length);
      const eta = ((Date.now() - started) / done) * (todo.length - done);
      log(`classified ${done} / ${todo.length}  RH gap ${RH.gapMs} ms  ETA ${(eta / 3_600_000).toFixed(1)}h`);
    }
  }

  // Aggregate.
  type Bucket = { holders: number; usd: number };
  const empty = (): Bucket => ({ holders: 0, usd: 0 });
  const by: Record<ExposureStatus, Bucket> = { exposed: empty(), "not-observed": empty(), contract: empty(), keyless: empty() };
  const seenOn: Record<string, Bucket> = {};
  const perToken = new Map<number, { exposed: number; notObserved: number; contract: number; keyless: number }>();
  let unknownUsd = 0;
  const contracts: { address: string; usd: number; topToken: string }[] = [];
  for (const [a, v] of holders) {
    const acct = cache[a]!;
    by[acct.status].holders++;
    by[acct.status].usd += v;
    if (acct.seenOn) {
      seenOn[acct.seenOn] ??= empty();
      seenOn[acct.seenOn]!.holders++;
      seenOn[acct.seenOn]!.usd += v;
    }
    if (acct.status === "not-observed" && acct.unknown.length) unknownUsd += v;
    for (const [t, tv] of holderTokens.get(a)!) {
      const row = perToken.get(t) ?? { exposed: 0, notObserved: 0, contract: 0, keyless: 0 };
      if (acct.status === "exposed") row.exposed += tv;
      else if (acct.status === "not-observed") row.notObserved += tv;
      else if (acct.status === "contract") row.contract += tv;
      else row.keyless += tv;
      perToken.set(t, row);
    }
    if (acct.status === "contract") {
      const top = [...holderTokens.get(a)!.entries()].sort((x, y) => y[1] - x[1])[0]!;
      contracts.push({ address: a, usd: v, topToken: STOCK_TOKENS[top[0]]!.symbol });
    }
  }
  const eoaUsd = by.exposed.usd + by["not-observed"].usd;
  const totalUsd = Object.values(by).reduce((s, b) => s + b.usd, 0);
  const pricedCov = [...price.keys()].filter((i) => BigInt(scan.supply[i]!) > 0n).map((i) => ({ i, c: cov[i]! }));
  const covValues = pricedCov.map((x) => x.c).sort((a, b) => a - b);
  // Value-weighted coverage: share of total priced supply value held by the holders found.
  const supplyTotal = [...supplyUsd.values()].reduce((s, v) => s + v, 0);
  const foundTotal = [...holderUsd.values()].reduce((s, v) => s + v, 0);

  const tokens = [...perToken.entries()]
    .map(([t, r]) => ({ symbol: STOCK_TOKENS[t]!.symbol, ...r, eoa: r.exposed + r.notObserved, supplyUsd: supplyUsd.get(t) ?? 0, coverage: cov[t]! }))
    .sort((a, b) => b.exposed - a.exposed);

  const report = {
    generatedAt: new Date().toISOString(),
    chain: "Robinhood Chain mainnet (4663)",
    scan: { fromBlock: scan.cursor + 1, toBlock: scan.startBlock, finished: scan.done, transfers: scan.logs, sources: ["transfer-logs", ...(scan.sources ?? [])], balancesReadUntil: scan.updatedAt },
    method: {
      minUsd: MIN_USD,
      exposedMeans: "EOA with a sent transaction (nonce > 0) on Robinhood Chain, Ethereum, Arbitrum One or Base",
      notObservedMeans: "EOA with no sent transaction found on those chains; its key may still be public through off-chain signatures or other chains",
      excluded: "contracts (security depends on whoever controls them) and keyless burn/system addresses",
      pricing: "share-adjusted with uiMultiplier, Chainlink feeds on Robinhood Chain, feeds older than 4 days ignored",
    },
    pricedTokens: price.size,
    unpricedTokens: STOCK_TOKENS.length - price.size,
    coverage: {
      valueWeighted: supplyTotal > 0 ? foundTotal / supplyTotal : 0,
      minToken: covValues[0] ?? 0,
      medianToken: covValues[Math.floor(covValues.length / 2)] ?? 0,
    },
    totals: {
      pricedSupplyUsd: supplyTotal,
      foundUsd: totalUsd,
      eoaUsd,
      exposedShareOfEoaValue: eoaUsd > 0 ? by.exposed.usd / eoaUsd : 0,
      byStatus: by,
      exposedFirstSeenOn: seenOn,
      notObservedWithRpcGapsUsd: unknownUsd,
    },
    tokens,
    contractHolders: contracts.slice(0, 25),
  };
  writeFileSync(join(OUT, "report.json"), JSON.stringify(report, null, 2));

  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const md = [
    `# Quantum Exposure Report: Robinhood Chain stock tokens`,
    ``,
    `Generated ${report.generatedAt.slice(0, 16).replace("T", " ")} UTC on Robinhood Chain mainnet${scan.done ? "" : " (holder search unfinished)"}.`,
    ``,
    `**${pct(report.totals.exposedShareOfEoaValue)} of the stock-token value held by wallets (EOAs) sits behind a public key** that has already signed a transaction on Robinhood Chain, Ethereum, Arbitrum or Base: ${formatUsd(by.exposed.usd)} of ${formatUsd(eoaUsd)}.`,
    ``,
    `| | Holders | Value |`,
    `|---|---:|---:|`,
    `| EOA, key exposed | ${by.exposed.holders} | ${formatUsd(by.exposed.usd)} |`,
    `| EOA, no transaction observed | ${by["not-observed"].holders} | ${formatUsd(by["not-observed"].usd)} |`,
    `| Contracts (excluded) | ${by.contract.holders} | ${formatUsd(by.contract.usd)} |`,
    `| Burn/system addresses (excluded) | ${by.keyless.holders} | ${formatUsd(by.keyless.usd)} |`,
    ``,
    `Contracts hold ${pct(totalUsd > 0 ? by.contract.usd / totalUsd : 0)} of the value found, much of it in AMM pools. Their safety depends on the keys that control or can withdraw from them (liquidity providers, depositors, admins), which this report doesn't trace. Leaving them out keeps the headline conservative.`,
    ``,
    `Coverage: the holders found hold ${pct(report.coverage.valueWeighted)} of the priced supply by value (lowest single token ${pct(report.coverage.minToken)}, median ${pct(report.coverage.medianToken)}). ${price.size} of ${STOCK_TOKENS.length} tokens have a live Chainlink feed; the rest are left out. Holders under ${formatUsd(MIN_USD)} are left out.`,
    ``,
    `## Top tokens by exposed value`,
    ``,
    `| Token | Exposed | EOA total | Exposed share | In contracts |`,
    `|---|---:|---:|---:|---:|`,
    ...tokens.slice(0, 15).map((t) => `| ${t.symbol} | ${formatUsd(t.exposed)} | ${formatUsd(t.eoa)} | ${t.eoa > 0 ? pct(t.exposed / t.eoa) : "–"} | ${formatUsd(t.contract)} |`),
    ``,
    `## Method`,
    ``,
    scan.sources?.includes("blockscout-pro")
      ? `- Holders: Blockscout's holder index for each priced token (largest first, until the listed balances cover ≥99.5% of supply), plus every address in a Transfer between blocks ${report.scan.fromBlock} and ${report.scan.toBlock}. Every balance is read on-chain; the index only says where to look.`
      : `- Holders: every address in a Transfer of a priced stock token between blocks ${report.scan.fromBlock} and ${report.scan.toBlock}, scanning back from the newest block. Every balance is read on-chain.`,
    `- "Exposed": ${report.method.exposedMeans}. Any signed transaction makes the secp256k1 public key recoverable; a large enough quantum computer running Shor's algorithm could then derive the private key.`,
    `- "No transaction observed" is not "safe": ${report.method.notObservedMeans}.`,
    `- Excluded: ${report.method.excluded}.`,
    `- Pricing: ${report.method.pricing}.`,
    `- No individual wallet is named in this report.`,
  ].join("\n");
  writeFileSync(join(OUT, "report.md"), md + "\n");
  console.log(md);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
