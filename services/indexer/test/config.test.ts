import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CURRENT_TESTNET_POOL } from "@shorproof/chain";
import { loadConfig } from "../src/config";
import { KNOWN_POOLS } from "../src/known";

const load = (env: Record<string, string>) => loadConfig(env, "/data-default");
const deployment = (v: string) =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../../deployments/testnet-pool-${v}.json`, import.meta.url)), "utf8")) as {
    pool: string;
    deployBlock: number;
    version: string;
  };

describe("known pools", () => {
  it("match the deployment records", () => {
    for (const v of ["v2", "v3"]) {
      const d = deployment(v);
      const k = KNOWN_POOLS.find((x) => x.version === v)!;
      expect(k).toEqual({ version: d.version, pool: d.pool.toLowerCase(), deployBlock: BigInt(d.deployBlock) });
    }
  });
});

describe("loadConfig", () => {
  it("defaults to the wallet's pool, with its version and deploy block", () => {
    const c = load({});
    expect(c.pool).toBe(CURRENT_TESTNET_POOL.pool.toLowerCase());
    expect(c.poolVersion).toBe(CURRENT_TESTNET_POOL.version);
    expect(c.deployBlock).toBe(CURRENT_TESTNET_POOL.deployBlock);
    expect(c.batch).toBe(CURRENT_TESTNET_POOL.version === "v3");
    expect(c).toMatchObject({ port: 8788, allowedOrigin: "*", dataDir: "/data-default", confirmations: 8n, logChunk: 25_000n });
  });

  it("knows Pool v2 and Pool v3 by address; v3 turns on the batch events", () => {
    expect(load({ INDEXER_POOL: "0xa6b1874d36aA7C0EED8D70191f3686839336aCEA" })).toMatchObject({ poolVersion: "v2", batch: false, deployBlock: 162_175_850n });
    expect(load({ INDEXER_POOL: "0x438b4467F8f833673e868401a3792b98A429739E" })).toMatchObject({ poolVersion: "v3", batch: true, deployBlock: 163_821_086n });
  });

  it("needs the version and deploy block for a pool it doesn't know", () => {
    const pool = "0x00000000000000000000000000000000000000aa";
    expect(() => load({ INDEXER_POOL: pool })).toThrow(/INDEXER_POOL_VERSION/);
    expect(() => load({ INDEXER_POOL: pool, INDEXER_POOL_VERSION: "v3" })).toThrow(/INDEXER_DEPLOY_BLOCK/);
    expect(load({ INDEXER_POOL: pool, INDEXER_POOL_VERSION: "v3", INDEXER_DEPLOY_BLOCK: "100" })).toMatchObject({ batch: true, deployBlock: 100n });
    expect(() => load({ INDEXER_POOL: pool, INDEXER_POOL_VERSION: "v4", INDEXER_DEPLOY_BLOCK: "1" })).toThrow(/one of/);
    expect(() => load({ INDEXER_POOL: pool, INDEXER_POOL_VERSION: "v2", INDEXER_DEPLOY_BLOCK: "1e6" })).toThrow(/block number/);
  });

  it("refuses a version that contradicts a known pool", () => {
    expect(() => load({ INDEXER_POOL: "0x438b4467F8f833673e868401a3792b98A429739E", INDEXER_POOL_VERSION: "v2" })).toThrow(/is Pool v3/);
  });

  it("takes one CORS origin, exactly as browsers send it", () => {
    expect(load({ INDEXER_ALLOWED_ORIGIN: "https://app.shorproof.dev" }).allowedOrigin).toBe("https://app.shorproof.dev");
    for (const bad of ["https://app.shorproof.dev/", "app.shorproof.dev", "https://a.dev,https://b.dev"]) {
      expect(() => load({ INDEXER_ALLOWED_ORIGIN: bad })).toThrow(/INDEXER_ALLOWED_ORIGIN/);
    }
  });

  it("validates numbers and stays on testnet", () => {
    expect(load({ INDEXER_PORT: "3312", INDEXER_CONFIRMATIONS: "0" })).toMatchObject({ port: 3312, confirmations: 0n });
    expect(() => load({ INDEXER_PORT: "abc" })).toThrow(/INDEXER_PORT/);
    expect(() => load({ INDEXER_CHAIN_ID: "4663" })).toThrow(/testnet-only/);
  });
});
