/**
 * Quantum Exposure Report, step 3: copy the aggregates the site shows into apps/site/lib/exposure.json.
 *
 *   pnpm --filter @shorproof/qscore exposure:publish      (after exposure:report)
 *
 * Aggregates only: no holder or contract address leaves .data/exposure.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, http } from "viem";
import { STOCK_TOKENS, robinhood } from "@shorproof/chain";
import { EXPOSURE_DIR } from "./exposure-lib";

type Bucket = { holders: number; usd: number };
interface Report {
  generatedAt: string;
  scan: { fromBlock: number; toBlock: number; finished: boolean; transfers: number; balancesReadUntil: string };
  method: { minUsd: number };
  pricedTokens: number;
  coverage: { valueWeighted: number; minToken: number; medianToken: number };
  totals: {
    pricedSupplyUsd: number;
    foundUsd: number;
    eoaUsd: number;
    exposedShareOfEoaValue: number;
    byStatus: Record<"exposed" | "not-observed" | "contract" | "keyless", Bucket>;
    exposedFirstSeenOn: Record<string, Bucket>;
    notObservedWithRpcGapsUsd: number;
  };
  tokens: { symbol: string; exposed: number; notObserved: number; contract: number; keyless: number; eoa: number; supplyUsd: number; coverage: number }[];
}

const OUT = join(import.meta.dirname, "../../../apps/site/lib/exposure.json");
const CHAINS = ["Robinhood Chain", "Ethereum", "Arbitrum One", "Base"];
const round = (x: number) => Math.round(x);

async function main() {
  const r = JSON.parse(readFileSync(join(EXPOSURE_DIR, "report.json"), "utf8")) as Report;
  if (!r.scan.finished) throw new Error("the holder scan hasn't finished; not publishing partial numbers");
  const client = createPublicClient({ chain: robinhood, transport: http(process.env.ROBINHOOD_RPC_URL, { retryCount: 6, retryDelay: 2_000 }) });
  const [from, to] = await Promise.all([client.getBlock({ blockNumber: BigInt(r.scan.fromBlock) }), client.getBlock({ blockNumber: BigInt(r.scan.toBlock) })]);
  const iso = (t: bigint) => new Date(Number(t) * 1000).toISOString();
  const b = r.totals.byStatus;
  const bucket = (x: Bucket) => ({ holders: x.holders, usd: round(x.usd) });

  const data = {
    generatedAt: r.generatedAt,
    chain: "Robinhood Chain mainnet (chain ID 4663)",
    scan: {
      fromBlock: r.scan.fromBlock,
      fromTime: iso(from.timestamp),
      toBlock: r.scan.toBlock,
      toTime: iso(to.timestamp),
      transfers: r.scan.transfers,
      balancesReadUntil: r.scan.balancesReadUntil,
    },
    minUsd: r.method.minUsd,
    pricedTokens: r.pricedTokens,
    totalTokens: STOCK_TOKENS.length,
    coverage: r.coverage,
    exposedShare: r.totals.exposedShareOfEoaValue,
    eoaUsd: round(r.totals.eoaUsd),
    foundUsd: round(r.totals.foundUsd),
    pricedSupplyUsd: round(r.totals.pricedSupplyUsd),
    byStatus: { exposed: bucket(b.exposed), notObserved: bucket(b["not-observed"]), contract: bucket(b.contract), keyless: bucket(b.keyless) },
    firstSeenOn: CHAINS.map((chain) => ({ chain, ...bucket(r.totals.exposedFirstSeenOn[chain] ?? { holders: 0, usd: 0 }) })),
    notObservedWithRpcGapsUsd: round(r.totals.notObservedWithRpcGapsUsd),
    tokens: r.tokens
      .filter((t) => t.eoa > 0)
      .slice(0, 12)
      .map((t) => ({ symbol: t.symbol, exposed: round(t.exposed), eoa: round(t.eoa), contract: round(t.contract), coverage: t.coverage })),
  };
  writeFileSync(OUT, JSON.stringify(data, null, 2) + "\n");
  console.log(`wrote ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
