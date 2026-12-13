import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { CURRENT_TESTNET_POOL, POOL_V2_TESTNET, POOL_V3_TESTNET, type PoolDeployment } from "../src";

interface Record_ {
  chainId: number;
  version: string;
  pool: string;
  deployBlock: number;
  quoter: string;
  routes: Record<string, string>;
  contracts: Record<string, string>;
}

const record = (v: string): Record_ =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../../deployments/testnet-pool-${v}.json`, import.meta.url)), "utf8")) as Record_;

describe("testnet pools match their deployment records", () => {
  const cases: [string, PoolDeployment][] = [
    ["v2", POOL_V2_TESTNET],
    ["v3", POOL_V3_TESTNET],
  ];
  for (const [v, d] of cases) {
    it(`Pool ${v}`, () => {
      const r = record(v);
      expect(d.version).toBe(r.version);
      expect(d.chainId).toBe(r.chainId);
      expect(getAddress(d.pool)).toBe(getAddress(r.pool));
      expect(d.deployBlock).toBe(BigInt(r.deployBlock));
      expect(getAddress(d.swap!.quoter)).toBe(getAddress(r.quoter));
      expect(new Set(d.swap!.routes.map((x) => x.toLowerCase()))).toEqual(new Set(Object.values(r.routes).map((x) => x.toLowerCase())));
      if (r.contracts.orderVerifier) expect(getAddress(d.batch!.hatch)).toBe(getAddress(r.contracts.hatch!));
      else expect(d.batch).toBeUndefined();
    });
  }

  it("apps default to Pool v3", () => {
    expect(CURRENT_TESTNET_POOL).toBe(POOL_V3_TESTNET);
  });
});
