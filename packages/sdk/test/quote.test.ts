import { describe, expect, it } from "vitest";
import { decodeRoute, minOutForSlippage } from "../src/quote";

// abi.encode(PoolKey(AMZN, AMD, 3000, 60, 0)): DeployPoolV2's first test pool.
const ROUTE =
  "0x0000000000000000000000005884ad2f920c162cfbbacc88c9c51aa75ec09e0200000000000000000000000071178bac73cbeb415514eb542a8995b82669778d0000000000000000000000000000000000000000000000000000000000000bb8000000000000000000000000000000000000000000000000000000000000003c0000000000000000000000000000000000000000000000000000000000000000" as const;

describe("quotes", () => {
  it("decodes the adapter's route bytes", () => {
    expect(decodeRoute(ROUTE)).toEqual({
      currency0: "0x5884ad2f920c162cfbbacc88c9c51aa75ec09e02",
      currency1: "0x71178bac73cbeb415514eb542a8995b82669778d",
      fee: 3000,
      tickSpacing: 60,
      hooks: "0x0000000000000000000000000000000000000000",
    });
  });

  it("turns a quote and a slippage tolerance into a minimum, rounding down", () => {
    expect(minOutForSlippage(1_000_000n, 50)).toBe(995_000n);
    expect(minOutForSlippage(999n, 1)).toBe(998n);
    expect(minOutForSlippage(1000n, 0)).toBe(1000n);
    expect(() => minOutForSlippage(1000n, 10_001)).toThrow();
    expect(() => minOutForSlippage(1000n, 0.5)).toThrow();
  });
});
