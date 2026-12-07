/** Human decimal amounts <-> raw token units. Every listed Stock token has 18 decimals. */
export const DECIMALS = 18;
const SCALE = 10n ** BigInt(DECIMALS);

/** "0.05" -> 50000000000000000n. Plain decimals only: no signs, exponents or separators. */
export function parseAmount(text: string, decimals = DECIMALS): bigint {
  const s = text.trim();
  const m = /^(\d{1,30})(?:\.(\d{1,36}))?$/.exec(s);
  if (!m) throw new Error(`"${s.slice(0, 40)}" is not a plain decimal amount (like 0.05)`);
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new Error(`at most ${decimals} decimal places`);
  const raw = BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
  if (raw <= 0n) throw new Error("amount must be greater than zero");
  return raw;
}

/** 48637705197941312n -> "0.048637705197941312"; trailing zeros dropped. */
export function formatAmount(raw: bigint, decimals = DECIMALS): string {
  const neg = raw < 0n;
  const v = neg ? -raw : raw;
  const scale = 10n ** BigInt(decimals);
  const whole = v / scale;
  const frac = (v % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

export const ONE = SCALE;
