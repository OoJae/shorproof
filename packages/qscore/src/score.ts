import { createPublicClient, formatUnits, getAddress, http, type Address, type PublicClient } from "viem";
import { arbitrum, base, mainnet } from "viem/chains";
import {
  BASE_ASSETS,
  CHAINLINK_FEEDS,
  MAX_CRYPTO_FEED_AGE_SECONDS,
  MAX_EQUITY_FEED_AGE_SECONDS,
  STOCK_TOKENS,
  chainlinkAggregatorAbi,
  erc20Abi,
  robinhood,
  stockTokenAbi,
} from "@shorproof/chain";
import {
  accountKind,
  exposureStatus,
  usdValue,
  verdictFor,
  type AccountKind,
  type ChainNonce,
  type ExposureStatus,
  type Verdict,
} from "./classify";

export interface Holding {
  symbol: string;
  name: string;
  kind: "native" | "base" | "stock";
  chain: "Robinhood Chain" | "Ethereum";
  amount: string; // human-readable, share-adjusted for stock tokens
  usd: number | null; // null = no fresh price feed
}

export interface QScoreResult {
  address: Address;
  checkedAt: string;
  account: AccountKind;
  status: ExposureStatus;
  nonces: ChainNonce[];
  holdings: Holding[];
  totalUsd: number;
  unpriced: number;
  verdict: Verdict;
}

export interface ScoreClients {
  robinhood: PublicClient;
  ethereum: PublicClient;
  /** Extra chains checked only for nonce (key exposure), not balances. */
  exposureOnly: { name: string; client: PublicClient }[];
}

export function defaultClients(env: Record<string, string | undefined> = process.env): ScoreClients {
  const mk = (chain: Parameters<typeof createPublicClient>[0]["chain"], url?: string) =>
    createPublicClient({ chain, transport: http(url, { batch: true, timeout: 10_000 }) }) as PublicClient;
  return {
    robinhood: mk(robinhood, env.ROBINHOOD_RPC_URL),
    ethereum: mk(mainnet, env.ETHEREUM_RPC_URL ?? "https://ethereum-rpc.publicnode.com"),
    exposureOnly: [
      { name: "Arbitrum One", client: mk(arbitrum, env.ARBITRUM_RPC_URL) },
      { name: "Base", client: mk(base, env.BASE_RPC_URL) },
    ],
  };
}

async function safeNonce(name: string, client: PublicClient, address: Address): Promise<ChainNonce> {
  try {
    return { chainId: client.chain!.id, name, nonce: await client.getTransactionCount({ address }) };
  } catch {
    return { chainId: client.chain?.id ?? 0, name, nonce: null };
  }
}

type Price = { answer: bigint; decimals: number } | null;
interface FeedReq {
  address: Address;
  decimals: number;
  maxAge: number; // seconds
}

async function readPrices(client: PublicClient, feeds: FeedReq[]): Promise<Price[]> {
  if (feeds.length === 0) return [];
  const res = await client.multicall({
    contracts: feeds.map((f) => ({ address: f.address, abi: chainlinkAggregatorAbi, functionName: "latestRoundData" }) as const),
    allowFailure: true,
  });
  const now = BigInt(Math.floor(Date.now() / 1000));
  return res.map((r, i) => {
    if (r.status !== "success") return null;
    const [, answer, , updatedAt] = r.result;
    const f = feeds[i]!;
    if (answer <= 0n || now - updatedAt > BigInt(f.maxAge)) return null;
    return { answer, decimals: f.decimals };
  });
}

/**
 * Score one address. Never logs or persists the address (privacy requirement:
 * Q-Score lookups must not be recorded).
 */
export async function scoreAddress(input: string, clients: ScoreClients = defaultClients()): Promise<QScoreResult> {
  const address = getAddress(input); // throws on invalid input
  const rh = clients.robinhood;

  // --- account type + exposure (parallel) ---
  const [code, rhNonce, ethNonce, ...otherNonces] = await Promise.all([
    rh.getCode({ address }).catch(() => undefined),
    safeNonce("Robinhood Chain", rh, address),
    safeNonce("Ethereum", clients.ethereum, address),
    ...clients.exposureOnly.map((c) => safeNonce(c.name, c.client, address)),
  ]);
  const kind = accountKind(code);
  const nonces = [rhNonce, ethNonce, ...otherNonces];
  const status = exposureStatus(kind, nonces, address);

  // --- balances on Robinhood Chain: ETH, base assets, all verified stock tokens ---
  const baseList = Object.entries(BASE_ASSETS);
  const [rhEth, ethEth, raw] = await Promise.all([
    rh.getBalance({ address }),
    clients.ethereum.getBalance({ address }).catch(() => 0n),
    rh.multicall({
      contracts: [
        ...baseList.map(([, a]) => ({ address: a.address, abi: erc20Abi, functionName: "balanceOf", args: [address] }) as const),
        ...STOCK_TOKENS.map((t) => ({ address: t.address, abi: stockTokenAbi, functionName: "balanceOf", args: [address] }) as const),
      ],
      allowFailure: true,
    }),
  ]);
  const baseBalances = raw.slice(0, baseList.length).map((r) => (r.status === "success" ? (r.result as bigint) : 0n));
  const stockRaw = raw.slice(baseList.length).map((r) => (r.status === "success" ? (r.result as bigint) : 0n));
  const heldStocks = STOCK_TOKENS.map((t, i) => ({ t, raw: stockRaw[i]! })).filter((s) => s.raw > 0n);

  // Share-adjusted balances (splits/dividends live in uiMultiplier; raw balanceOf is NOT a share count).
  const ui = heldStocks.length
    ? await rh.multicall({
        contracts: heldStocks.map((s) => ({ address: s.t.address, abi: stockTokenAbi, functionName: "balanceOfUI", args: [address] }) as const),
        allowFailure: true,
      })
    : [];
  const shareBalances = heldStocks.map((s, i) => (ui[i]?.status === "success" ? (ui[i]!.result as bigint) : s.raw));

  // --- prices: ETH, base assets, stock feeds ---
  const crypto = (address: Address): FeedReq => ({ address, decimals: 8, maxAge: MAX_CRYPTO_FEED_AGE_SECONDS });
  const feedReqs: FeedReq[] = [crypto(CHAINLINK_FEEDS.ETH_USD), ...baseList.map(([, a]) => crypto(a.feed))];
  const stockFeedIdx: (number | null)[] = heldStocks.map((s) => {
    if (!s.t.feed) return null;
    feedReqs.push({ address: s.t.feed.address, decimals: s.t.feed.decimals, maxAge: MAX_EQUITY_FEED_AGE_SECONDS });
    return feedReqs.length - 1;
  });
  const prices = await readPrices(rh, feedReqs);
  const ethPrice = prices[0] ?? null;

  const holdings: Holding[] = [];
  const val = (amt: bigint, dec: number, p: Price) => (p ? usdValue(amt, dec, p.answer, p.decimals) : null);

  if (rhEth > 0n) holdings.push({ symbol: "ETH", name: "Ether", kind: "native", chain: "Robinhood Chain", amount: formatUnits(rhEth, 18), usd: val(rhEth, 18, ethPrice) });
  if (ethEth > 0n) holdings.push({ symbol: "ETH", name: "Ether", kind: "native", chain: "Ethereum", amount: formatUnits(ethEth, 18), usd: val(ethEth, 18, ethPrice) });
  baseList.forEach(([sym, a], i) => {
    const bal = baseBalances[i]!;
    if (bal > 0n) holdings.push({ symbol: sym, name: sym, kind: "base", chain: "Robinhood Chain", amount: formatUnits(bal, a.decimals), usd: val(bal, a.decimals, prices[1 + i] ?? null) });
  });
  heldStocks.forEach((s, i) => {
    const shares = shareBalances[i]!;
    const idx = stockFeedIdx[i];
    holdings.push({
      symbol: s.t.symbol,
      name: s.t.name,
      kind: "stock",
      chain: "Robinhood Chain",
      amount: formatUnits(shares, s.t.decimals),
      usd: idx == null ? null : val(shares, s.t.decimals, prices[idx] ?? null),
    });
  });

  holdings.sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1));
  const totalUsd = holdings.reduce((sum, h) => sum + (h.usd ?? 0), 0);
  const unpriced = holdings.filter((h) => h.usd == null).length;

  return {
    address,
    checkedAt: new Date().toISOString(),
    account: kind,
    status,
    nonces,
    holdings,
    totalUsd,
    unpriced,
    verdict: verdictFor(status, totalUsd),
  };
}
