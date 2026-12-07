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
import { createPublicClient, http, type Address, type PublicClient } from "viem";
import { arbitrum, base, mainnet } from "viem/chains";
import { MAX_EQUITY_FEED_AGE_SECONDS, STOCK_TOKENS, chainlinkAggregatorAbi, robinhood, stockTokenAbi } from "@shorproof/chain";
import { accountKind, exposureStatus, formatUsd, isKeylessAddress, type ChainNonce, type ExposureStatus } from "../src/classify";
import { EXPOSURE_DIR as OUT, coverage, type HoldersState } from "./exposure-lib";

const MIN_USD = Number(process.env.EXPOSURE_MIN_USD ?? "1");
const CHUNK = 100;

const mk = (chain: Parameters<typeof createPublicClient>[0]["chain"], url?: string) =>
  createPublicClient({ chain, transport: http(url, { batch: { batchSize: 50, wait: 10 }, timeout: 30_000, retryCount: 6, retryDelay: 1_500 }) }) as PublicClient;
const rh = mk(robinhood, process.env.ROBINHOOD_RPC_URL);
const others: { name: string; client: PublicClient }[] = [
  { name: "Ethereum", client: mk(mainnet, process.env.ETHEREUM_RPC_URL ?? "https://ethereum-rpc.publicnode.com") },
  { name: "Arbitrum One", client: mk(arbitrum, process.env.ARBITRUM_RPC_URL) },
  { name: "Base", client: mk(base, process.env.BASE_RPC_URL) },
];

interface Account {
  status: ExposureStatus;
  kind: string;
  /** Chain where a sent transaction was first found (checks stop there), or null. */
  seenOn: string | null;
  /** Chains whose RPC failed; an account is only "not observed" when every chain answered. */
  unknown: string[];
}

async function nonce(name: string, client: PublicClient, address: Address): Promise<ChainNonce> {
  try {
    return { chainId: client.chain!.id, name, nonce: await client.getTransactionCount({ address }) };
  } catch {
    return { chainId: client.chain!.id, name, nonce: null };
  }
}

/** getCode + Robinhood Chain nonce first; other chains only while no transaction has been seen. */
async function classify(address: Address): Promise<Account> {
  if (isKeylessAddress(address)) return { status: "keyless", kind: "keyless", seenOn: null, unknown: [] };
  const [code, rhNonce] = await Promise.all([rh.getCode({ address }), nonce("Robinhood Chain", rh, address)]);
  const kind = accountKind(code);
  if (kind === "contract") return { status: "contract", kind, seenOn: null, unknown: [] };
  const nonces = [rhNonce];
  for (const o of others) {
    if (nonces.some((n) => (n.nonce ?? 0) > 0)) break;
    nonces.push(await nonce(o.name, o.client, address));
  }
  const status = exposureStatus(kind, nonces, address);
  return {
    status,
    kind,
    seenOn: nonces.find((n) => (n.nonce ?? 0) > 0)?.name ?? null,
    unknown: status === "exposed" ? [] : nonces.filter((n) => n.nonce === null).map((n) => n.name),
  };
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
  for (let i = 0; i < todo.length; i += CHUNK) {
    const slice = todo.slice(i, i + CHUNK);
    const res = await Promise.all(slice.map((a) => classify(a as Address)));
    slice.forEach((a, j) => (cache[a] = res[j]!));
    writeFileSync(cachePath + ".tmp", JSON.stringify(cache));
    renameSync(cachePath + ".tmp", cachePath);
    if ((i / CHUNK) % 10 === 0) console.log(`classified ${Math.min(i + CHUNK, todo.length)} / ${todo.length}`);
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
