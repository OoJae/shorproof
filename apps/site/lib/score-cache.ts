import "server-only";
import { createPublicClient, getAddress, http, isAddress } from "viem";
import { mainnet } from "viem/chains";
import { normalize } from "viem/ens";
import { scoreAddress, type QScoreResult } from "@shorproof/qscore";

/**
 * Ephemeral in-memory cache so the result page and its OG image don't score twice.
 * Privacy: entries live in process memory for at most TTL_MS, are never written to
 * disk, and addresses are never logged.
 */
const TTL_MS = 5 * 60_000;
const MAX = 500;
const cache = new Map<string, { at: number; value: Promise<QScoreResult> }>();

export function getScore(address: string): Promise<QScoreResult> {
  const key = address.toLowerCase();
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  const value = scoreAddress(address);
  value.catch(() => cache.delete(key));
  cache.set(key, { at: now, value });
  if (cache.size > MAX) cache.delete(cache.keys().next().value!);
  return value;
}

const ens = createPublicClient({
  chain: mainnet,
  transport: http(process.env.ETHEREUM_RPC_URL ?? "https://ethereum-rpc.publicnode.com", { timeout: 8_000 }),
});

/** Accepts 0x addresses or ENS names. Returns null if it can't be resolved. */
export async function resolveTarget(input: string): Promise<string | null> {
  const s = decodeURIComponent(input).trim();
  // Accept any casing (users paste lowercase or badly-checksummed addresses);
  // canonicalize to the EIP-55 checksum form.
  if (isAddress(s, { strict: false })) return getAddress(s.toLowerCase());
  if (/^[^\s/]+\.eth$/i.test(s)) {
    try {
      return (await ens.getEnsAddress({ name: normalize(s) })) ?? null;
    } catch {
      return null;
    }
  }
  return null;
}
