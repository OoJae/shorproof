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

export const errorText = (e: unknown): string => {
  const m = e instanceof Error ? e.message : String(e);
  if (/user rejected|denied/i.test(m)) return "You rejected the request in your wallet.";
  return m.split("\n")[0]!.slice(0, 300);
};
