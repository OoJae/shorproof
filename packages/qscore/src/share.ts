import type { QScoreResult } from "./score";
import { formatUsd } from "./classify";

/** Short address for cards: 0x1234…abcd */
export function shortAddress(a: string): string {
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

/** Pre-filled X post. Deliberately avoids promising anything about $SHOR. */
export function shareText(r: Pick<QScoreResult, "status" | "totalUsd">, handle = "ShorProof_dev"): string {
  const usd = formatUsd(r.totalUsd);
  switch (r.status) {
    case "exposed":
      return r.totalUsd > 0
        ? `My wallet is NOT Shorproof. ${usd} sits behind an elliptic-curve key that's already public.\n\nQ-Day doesn't need my password. Is yours Shorproof? via @${handle}`
        : `My wallet is NOT Shorproof — its public key is already exposed on-chain.\n\nIs yours? via @${handle}`;
    case "not-observed":
      return `My wallet's key hasn't hit the chain yet… but it's still not Shorproof.\n\nCheck yours via @${handle}`;
    case "contract":
      return `My smart wallet is only as Shorproof as its signers.\n\nCheck yours via @${handle}`;
    case "keyless":
      return `That's a burn or system address: no one holds its key.\n\nCheck a real wallet via @${handle}`;
  }
}

export function xIntentUrl(text: string, url: string): string {
  const p = new URLSearchParams({ text, url });
  return `https://x.com/intent/post?${p.toString()}`;
}
