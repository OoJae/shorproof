/**
 * Quantum Exposure Report aggregates, written by `pnpm --filter @shorproof/qscore exposure:publish`.
 * Aggregates only: no holder or contract address is published.
 */
import data from "./exposure.json";

export const EXPOSURE = data;
export type Exposure = typeof data;

export const pct = (x: number, digits = 1) => `${(x * 100).toFixed(digits)}%`;

/** $1.23B / $45.6M / $789K / $12 */
export function usd(v: number): string {
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e4) return `$${Math.round(v / 1e3).toLocaleString("en-US")}K`;
  return `$${Math.round(v).toLocaleString("en-US")}`;
}

export const int = (n: number) => n.toLocaleString("en-US");

export const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
