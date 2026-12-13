/**
 * Non-secret settings, from ~/.config/shorproof-mcp/config.json (or $SHORPROOF_MCP_CONFIG).
 * Keys never live here: they are in the OS keychain (keystore.ts).
 *
 * {
 *   "mode": "agent",                          // "agent" (default) or "owner"
 *   "relayerUrl": "https://relay.shorproof.dev",
 *   "rpcUrl": "https://rpc.testnet.chain.robinhood.com",
 *   "autoApproveUpTo": { "AMD": "0.02" },     // sells above this need a human "yes" in the client
 *   "autoApproveDailyUpTo": { "AMD": "0.1" }, // and so does anything past this total per 24 hours
 *   "maxSlippageBps": 100,
 *   "maxFeeBps": 100,                         // refuse a relayer fee above this share of the amount
 *   "pool": "v3"                              // "v3" (default) or "v2", to reach notes left on Pool v2
 * }
 *
 * The pool is one of Shorproof's testnet pools: Pool v3 (swaps and batch orders) unless "pool"
 * says "v2". Each pool has its own keys. There is no mainnet setting. For tests against a local
 * fork only, $SHORPROOF_MCP_DEPLOYMENT may name a deployment JSON (e.g. a pool deployed on the
 * fork); it is refused unless the RPC is on localhost.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CURRENT_TESTNET_POOL, type PoolDeployment, POOL_V2_TESTNET, POOL_V3_TESTNET, robinhoodTestnet } from "@shorproof/chain";
import { decodeRoute, type Hex } from "@shorproof/sdk";
import { parseAmount } from "./amounts";

export type Mode = "owner" | "agent";

export interface Asset {
  symbol: string;
  token: Hex;
  decimals: number;
}

export interface Route {
  /** "AMD/AMZN": the two symbols in alphabetical order. */
  name: string;
  bytes: Hex;
  tokens: [Hex, Hex];
}

export interface ServerConfig {
  mode: Mode;
  chainId: number;
  pool: Hex;
  /** Pool v3: batch orders (place_order, list_orders, cancel_order). */
  batch: boolean;
  deployBlock: bigint;
  quoter: Hex;
  assets: Asset[];
  routes: Route[];
  rpcUrl: string;
  relayerUrl: string;
  explorer: string;
  /**
   * Per sold symbol, the largest raw amount a swap may sell without a human approving it in the
   * client. Missing symbol: `defaultAutoApprove`. Owner mode defaults to 0 (every swap asks);
   * agent mode defaults to unlimited (the policy's caps already bound each swap).
   */
  autoApproveUpTo: Record<string, bigint>;
  defaultAutoApprove: bigint;
  /**
   * Per sold symbol, the most that auto-approved sells (amount + fee) may add up to in any 24 hours;
   * past it, every sell asks. Missing symbol: 5 × its per-swap limit (unlimited in agent mode).
   */
  autoApproveDailyUpTo: Record<string, bigint>;
  /** The largest relayer fee accepted, as basis points of the amount it moves. */
  maxFeeBps: number;
  /** Where auto-approved sells are recorded (next to the config file). */
  ledgerPath: string;
  /** The most slippage a caller may ask for (basis points). */
  maxSlippageBps: number;
}

/** Hard ceiling on slippage whatever the config says: 10%. */
export const SLIPPAGE_CEILING_BPS = 1000;
/** Hard ceiling on the relayer fee whatever the config says: 10% of the amount. */
export const FEE_CEILING_BPS = 1000;
export const DEFAULT_FEE_BPS = 100;
export const DEFAULT_SLIPPAGE_BPS = 50;
const UNLIMITED = (1n << 128n) - 1n;

export const configPath = (): string =>
  process.env.SHORPROOF_MCP_CONFIG ?? join(homedir(), ".config", "shorproof-mcp", "config.json");

function deploymentRoutes(d: PoolDeployment, assets: Asset[]): Route[] {
  if (!d.swap) throw new Error("this pool has no swaps");
  const sym = (t: Hex) => assets.find((a) => a.token === t)?.symbol;
  return d.swap.routes.map((bytes) => {
    const k = decodeRoute(bytes);
    const a = sym(k.currency0);
    const b = sym(k.currency1);
    if (!a || !b) throw new Error("route trades an unlisted token");
    return { name: [a, b].sort().join("/"), bytes: bytes.toLowerCase() as Hex, tokens: [k.currency0, k.currency1] };
  });
}

/** A deployment from JSON (deployBlock as a decimal string), for local forks only. */
export function parseDeployment(text: string): PoolDeployment {
  const d = JSON.parse(text) as Record<string, unknown>;
  const addr = (v: unknown, what: string): Hex => {
    if (typeof v !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`deployment: ${what} is not an address`);
    return v as Hex;
  };
  const swap = d.swap as { quoter: unknown; routes: unknown } | undefined;
  const batch = d.batch as { hatch: unknown } | undefined;
  if (!Array.isArray(d.assets) || !swap || !Array.isArray(swap.routes)) throw new Error("deployment: needs assets and swap routes");
  return {
    version: String(d.version),
    chainId: Number(d.chainId),
    pool: addr(d.pool, "pool"),
    deployBlock: BigInt(String(d.deployBlock)),
    assets: (d.assets as Record<string, unknown>[]).map((a) => ({ symbol: String(a.symbol), name: String(a.name ?? a.symbol), address: addr(a.address, "asset"), decimals: Number(a.decimals) })),
    swap: { quoter: addr(swap.quoter, "quoter"), routes: swap.routes.map((r) => String(r) as Hex) },
    ...(batch ? { batch: { hatch: addr(batch.hatch, "hatch") } } : {}),
  };
}

/** The testnet pools a config can pick with "pool". Both have swaps; v3 also has batch orders. */
const TESTNET_POOLS: Record<string, PoolDeployment> = { v2: POOL_V2_TESTNET, v3: POOL_V3_TESTNET };

export function loadConfig(raw?: unknown, deploymentOverride?: PoolDeployment): ServerConfig {
  const file = configPath();
  const j = (raw ?? (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {})) as Record<string, unknown>;
  const allowed = ["mode", "relayerUrl", "rpcUrl", "autoApproveUpTo", "autoApproveDailyUpTo", "maxSlippageBps", "maxFeeBps", "pool"];
  const unknownKeys = Object.keys(j).filter((k) => !allowed.includes(k));
  if (unknownKeys.length) throw new Error(`${file}: unknown settings ${unknownKeys.join(", ")}`);

  const mode = (j.mode ?? "agent") as Mode;
  if (mode !== "owner" && mode !== "agent") throw new Error(`${file}: mode must be "owner" or "agent"`);

  const pinned = j.pool === undefined ? CURRENT_TESTNET_POOL : TESTNET_POOLS[String(j.pool)];
  if (!pinned) throw new Error(`${file}: pool must be one of ${Object.keys(TESTNET_POOLS).join(", ")}`);
  const envDeployment = process.env.SHORPROOF_MCP_DEPLOYMENT;
  const d = deploymentOverride ?? (envDeployment ? parseDeployment(readFileSync(envDeployment, "utf8")) : pinned);
  if (d.chainId !== robinhoodTestnet.id) throw new Error("this build is testnet-only");
  const assets: Asset[] = d.assets.map((a) => ({ symbol: a.symbol, token: a.address.toLowerCase() as Hex, decimals: a.decimals }));
  const bySymbol = new Map(assets.map((a) => [a.symbol, a]));

  const amounts = (key: string): Record<string, bigint> => {
    const out: Record<string, bigint> = {};
    const raw = (j[key] ?? {}) as Record<string, unknown>;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${file}: ${key} must be an object`);
    for (const [s, v] of Object.entries(raw)) {
      if (!bySymbol.has(s)) throw new Error(`${file}: ${key} names an unlisted asset ${s}`);
      if (typeof v !== "string") throw new Error(`${file}: ${key}.${s} must be a decimal string`);
      out[s] = v.trim() === "0" ? 0n : parseAmount(v, bySymbol.get(s)!.decimals);
    }
    return out;
  };
  const autoApproveUpTo = amounts("autoApproveUpTo");
  const autoApproveDailyUpTo = amounts("autoApproveDailyUpTo");

  const bps = (key: string, fallback: number, ceiling: number) => {
    const v = j[key] === undefined ? fallback : Number(j[key]);
    if (!Number.isInteger(v) || v < 1 || v > ceiling) throw new Error(`${file}: ${key} must be an integer from 1 to ${ceiling}`);
    return v;
  };
  const maxSlippageBps = bps("maxSlippageBps", 100, SLIPPAGE_CEILING_BPS);
  const maxFeeBps = bps("maxFeeBps", DEFAULT_FEE_BPS, FEE_CEILING_BPS);

  const url = (v: unknown, fallback: string, what: string) => {
    const s = String(v ?? fallback);
    const u = new URL(s);
    const local = isLocal(s);
    if (u.protocol !== "https:" && !(local && u.protocol === "http:")) throw new Error(`${file}: ${what} must be https (or http on localhost)`);
    return s;
  };

  const rpcUrl = url(process.env.SHORPROOF_RPC_URL ?? j.rpcUrl, robinhoodTestnet.rpcUrls.default.http[0]!, "rpcUrl");
  if (envDeployment && !deploymentOverride && !isLocal(rpcUrl)) throw new Error("SHORPROOF_MCP_DEPLOYMENT is for local forks only (rpcUrl must be localhost)");
  return {
    mode,
    chainId: d.chainId,
    pool: d.pool.toLowerCase() as Hex,
    batch: d.batch !== undefined,
    deployBlock: d.deployBlock,
    quoter: d.swap!.quoter.toLowerCase() as Hex,
    assets,
    routes: deploymentRoutes(d, assets),
    rpcUrl,
    relayerUrl: url(process.env.SHORPROOF_RELAYER_URL ?? j.relayerUrl, "https://relay.shorproof.dev", "relayerUrl"),
    explorer: robinhoodTestnet.blockExplorers.default.url,
    autoApproveUpTo,
    defaultAutoApprove: mode === "owner" ? 0n : UNLIMITED,
    autoApproveDailyUpTo,
    maxFeeBps,
    ledgerPath: join(dirname(file), "auto-approved.json"),
    maxSlippageBps,
  };
}

function isLocal(url: string): boolean {
  const h = new URL(url).hostname;
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
}

export const assetBySymbol = (c: ServerConfig, symbol: string): Asset | undefined => c.assets.find((a) => a.symbol === symbol);
export const assetByToken = (c: ServerConfig, token: string): Asset | undefined =>
  c.assets.find((a) => a.token === token.toLowerCase());

/** The route that trades exactly these two tokens, if any. */
export const routeFor = (c: ServerConfig, a: Hex, b: Hex): Route | undefined =>
  c.routes.find((r) => (r.tokens[0] === a && r.tokens[1] === b) || (r.tokens[0] === b && r.tokens[1] === a));

export const autoApproveLimit = (c: ServerConfig, symbol: string): bigint => c.autoApproveUpTo[symbol] ?? c.defaultAutoApprove;

/** The most auto-approved sells of `symbol` may total in any 24 hours. */
export const autoApproveDailyLimit = (c: ServerConfig, symbol: string): bigint => {
  const set = c.autoApproveDailyUpTo[symbol];
  if (set !== undefined) return set;
  const perSwap = autoApproveLimit(c, symbol);
  return perSwap >= UNLIMITED ? UNLIMITED : perSwap * 5n;
};

/** True if `fee` is within the configured share of `amount` (the value the spend moves). */
export const feeWithinCap = (c: ServerConfig, fee: bigint, amount: bigint): boolean => fee * 10_000n <= amount * BigInt(c.maxFeeBps);
