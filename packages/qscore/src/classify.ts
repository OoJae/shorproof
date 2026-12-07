/**
 * Pure exposure classification — no I/O, fully unit-tested.
 *
 * Why nonce > 0 means "exposed": an EOA's secp256k1 public key is recoverable from
 * any transaction signature it has broadcast. Once public, Shor's algorithm on a
 * cryptographically relevant quantum computer could derive the private key.
 *
 * Why nonce == 0 is NOT "safe": off-chain signatures (permits, Sign-In-With-Ethereum,
 * exchange logins) and activity on chains we don't check also reveal the key. So the
 * honest label is "not observed", never "safe".
 */

export type AccountKind = "eoa" | "eoa-7702" | "contract";
export type ExposureStatus = "exposed" | "not-observed" | "contract";

/** EIP-7702 delegation designator prefix: an EOA whose code points at a delegate. */
const EIP7702_PREFIX = "0xef0100";

export function accountKind(code: string | undefined): AccountKind {
  if (!code || code === "0x") return "eoa";
  if (code.toLowerCase().startsWith(EIP7702_PREFIX)) return "eoa-7702";
  return "contract";
}

export interface ChainNonce {
  chainId: number;
  name: string;
  nonce: number | null; // null = RPC unavailable
}

export function exposureStatus(kind: AccountKind, nonces: ChainNonce[]): ExposureStatus {
  if (kind === "contract") return "contract";
  // 7702-delegated accounts are still controlled by the original EOA key.
  return nonces.some((n) => (n.nonce ?? 0) > 0) ? "exposed" : "not-observed";
}

export interface Verdict {
  headline: string;
  detail: string;
  tone: "danger" | "warn" | "neutral";
}

export function verdictFor(status: ExposureStatus, totalUsd: number): Verdict {
  const usd = formatUsd(totalUsd);
  switch (status) {
    case "exposed":
      return {
        tone: "danger",
        headline: totalUsd > 0 ? `Not Shorproof — ${usd} behind an exposed key` : "Not Shorproof — public key exposed",
        detail:
          "This wallet has signed on-chain transactions, so its elliptic-curve public key is public. A large enough quantum computer running Shor's algorithm could derive the private key from it.",
      };
    case "not-observed":
      return {
        tone: "warn",
        headline: "Key not seen on-chain — still not Shorproof",
        detail:
          "We found no transactions from this wallet on the chains we checked. Off-chain signatures (permits, logins) can still reveal its key, and the first transaction it sends will.",
      };
    case "contract":
      return {
        tone: "neutral",
        headline: "Contract account — only as strong as whoever controls it",
        detail:
          "Contracts have no key of their own. Their security depends on the keys that control them (multisig owners, admins, passkeys, guardians), which are usually elliptic-curve today.",
      };
  }
}

export function formatUsd(v: number): string {
  if (!Number.isFinite(v)) return "$0";
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 10_000) return `$${Math.round(v).toLocaleString("en-US")}`;
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * USD value of a fixed-point amount given a Chainlink answer.
 * amount has `decimals`, price has `priceDecimals`. Uses bigint until the final division.
 */
export function usdValue(amount: bigint, decimals: number, price: bigint, priceDecimals: number): number {
  if (amount <= 0n || price <= 0n) return 0;
  const scaled = (amount * price * 100n) / 10n ** BigInt(decimals + priceDecimals); // cents
  return Number(scaled) / 100;
}
