import { formatUnits, parseUnits } from "viem";

/** Display a raw amount with up to `maxFrac` decimals, trimming trailing zeros. */
export function fmt(raw: bigint, decimals = 18, maxFrac = 6): string {
  const s = formatUnits(raw, decimals);
  const [i, f = ""] = s.split(".");
  const frac = f.slice(0, maxFrac).replace(/0+$/, "");
  const int = BigInt(i!).toLocaleString("en-US");
  return frac ? `${int}.${frac}` : int;
}

/** Parse a user-typed amount; returns null for anything that isn't a positive number. */
export function parseAmount(input: string, decimals = 18): bigint | null {
  const s = input.trim().replace(/,/g, "");
  if (!/^\d*\.?\d*$/.test(s) || s === "" || s === ".") return null;
  try {
    const v = parseUnits(s, decimals);
    return v > 0n ? v : null;
  } catch {
    return null;
  }
}

export const shortHex = (h: string, n = 6) => (h.length > 2 * n + 2 ? `${h.slice(0, n + 2)}…${h.slice(-n)}` : h);

/** Pool reverts users can hit in normal use, in plain words. Matched by error name. */
const POOL_ERRORS: [RegExp, string][] = [
  [/\bRateLimited\b/, "The pool's withdrawal limit for this asset is used up for now. It refills over time; try a smaller amount or again later."],
  [/\bPaused\b/, "The pool is paused by its guardian (at most 7 days). Your funds stay in the pool; try again later."],
  [/\bHatchActive\b/, "The pool's emergency hatch has been triggered. Spending is closed; claims go through the hatch (see docs/EMERGENCY.md)."],
  [/\bCapExceeded\b/, "This deposit would take the pool over its cap for this asset while we're on testnet. Try a smaller amount."],
  [/\bShieldDisabled\b/, "Deposits of this asset are switched off right now."],
  [/\bUnknownRoot\b/, "The pool moved on while this was being proved. Refresh and try again."],
  [/\bNullifierAlreadySpent\b/, "One of these notes was already spent. Refresh your balance."],
  [/\bExpired\b/, "This spend passed its deadline before it landed. Try again."],
  [/\bInsufficientOutput\b/, "The price moved and the swap would have paid out less than your minimum, so it was refused. Nothing was spent; get a new quote."],
  [/\bRouteNotAllowed\b/, "This pair isn't open for private swaps yet."],
  [/\bWrongEpoch\b/, "The UTC day changed while the swap was in flight. Nothing was spent; try again."],
];

export const errorText = (e: unknown): string => {
  const m = e instanceof Error ? e.message : String(e);
  if (/user rejected|denied/i.test(m)) return "You rejected the request in your wallet.";
  for (const [re, text] of POOL_ERRORS) if (re.test(m)) return text;
  return m.split("\n")[0]!.slice(0, 300);
};
