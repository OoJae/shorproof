/**
 * Shorproof indexer (testnet). Follows the Pool's Shielded/Transacted/Swapped logs and serves
 * the same public data to everyone:
 *
 *   GET /info                       counts, root and synced block
 *   GET /leaves?from=0&limit=500    commitments + ciphertexts (or swap data), in tree order
 *   GET /nullifiers?from=0&limit=5000
 *
 * Wallets download everything and decrypt locally (packages/sdk `syncFromIndexer`), so the
 * indexer never learns which notes are whose. Privacy: no request logging of any kind; it
 * logs only sync progress.
 *
 *   pnpm --filter @shorproof/indexer start      (reads the repo-root .env if present)
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, http, type PublicClient } from "viem";
import { robinhoodTestnet } from "@shorproof/chain";
import { INDEXER_LIMITS, swapToWire, type IndexerInfo, type LeavesPage, type NullifiersPage } from "@shorproof/sdk";
import { loadConfig } from "./config";
import { PoolState, pageParams, type Snapshot } from "./state";
import { Syncer } from "./sync";

const VERSION = "0.2.0";
const here = dirname(fileURLToPath(import.meta.url));
const envFile = join(here, "../../../.env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const cfg = loadConfig(process.env, join(here, "../.data"));
const pub = createPublicClient({ chain: robinhoodTestnet, transport: http(cfg.rpcUrl, { timeout: 30_000 }) }) as PublicClient;

// ------------------------------------------------------------------ snapshot on disk

const snapFile = join(cfg.dataDir, `pool-${cfg.chainId}-${cfg.pool}.json`);

function loadSnapshot(): PoolState | undefined {
  if (!existsSync(snapFile)) return undefined;
  try {
    return PoolState.fromSnapshot(JSON.parse(readFileSync(snapFile, "utf8")) as Snapshot, cfg.chainId, cfg.pool);
  } catch (e) {
    console.error(`ignoring snapshot: ${(e as Error).message}`);
    return undefined;
  }
}

function saveSnapshot(st: PoolState) {
  mkdirSync(cfg.dataDir, { recursive: true });
  const tmp = `${snapFile}.tmp`;
  writeFileSync(tmp, JSON.stringify(st.toSnapshot(cfg.chainId, cfg.pool)));
  renameSync(tmp, snapFile);
}

// ------------------------------------------------------------------ sync loop

const syncer = new Syncer(pub, cfg, loadSnapshot());
let lastSave = 0;

async function loop() {
  for (;;) {
    try {
      const changed = await syncer.tick();
      const p = syncer.state.published;
      if (changed) console.log(`synced to ${p.syncedBlock}: ${p.leafCount} leaves, ${p.nullifierCount} nullifiers`);
      if (changed || Date.now() - lastSave > 60_000) {
        saveSnapshot(syncer.state);
        lastSave = Date.now();
      }
    } catch (e) {
      console.error(`sync: ${(e as Error).message.split("\n")[0]}`);
    }
    await new Promise((r) => setTimeout(r, cfg.pollMs));
  }
}

// ------------------------------------------------------------------ http

const hex32 = (x: bigint) => `0x${x.toString(16).padStart(64, "0")}` as const;

function send(res: ServerResponse, status: number, body: unknown, cache = "no-store") {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": cache,
    "access-control-allow-origin": cfg.allowedOrigin,
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

function info(): IndexerInfo & { stale: boolean } {
  const p = syncer.state.published;
  return {
    version: VERSION,
    chainId: cfg.chainId,
    pool: cfg.pool,
    deployBlock: cfg.deployBlock.toString(),
    syncedBlock: p.syncedBlock.toString(),
    leafCount: p.leafCount,
    nullifierCount: p.nullifierCount,
    root: hex32(p.root),
    stale: Date.now() - syncer.lastSuccess > 60_000,
  };
}

const server = createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": cfg.allowedOrigin,
      "access-control-allow-methods": "GET",
      "access-control-max-age": "86400",
    });
    return res.end();
  }
  if (req.method !== "GET") return send(res, 405, { error: "GET only" });
  const url = new URL(req.url ?? "/", "http://indexer");
  const st = syncer.state;
  const p = st.published;

  if (url.pathname === "/info" || url.pathname === "/") return send(res, 200, info());

  if (url.pathname === "/leaves") {
    const q = pageParams(url, INDEXER_LIMITS.leavesPerPage);
    if (!q) return send(res, 400, { error: "from and limit must be non-negative integers" });
    const end = Math.min(q.from + q.limit, p.leafCount);
    const leaves = st.leaves
      .slice(q.from, end)
      .map((l) => (l.swap ? { cm: hex32(l.cm), ct: l.ct, swap: swapToWire(l.swap) } : { cm: hex32(l.cm), ct: l.ct }));
    const body: LeavesPage = { from: q.from, leaves, next: end < p.leafCount ? end : null };
    // A full page below the published count never changes.
    return send(res, 200, body, leaves.length === q.limit ? "public, max-age=300" : "no-store");
  }

  if (url.pathname === "/nullifiers") {
    const q = pageParams(url, INDEXER_LIMITS.nullifiersPerPage);
    if (!q) return send(res, 400, { error: "from and limit must be non-negative integers" });
    const end = Math.min(q.from + q.limit, p.nullifierCount);
    const nullifiers = st.nullifiers.slice(q.from, end).map(hex32);
    const body: NullifiersPage = { from: q.from, nullifiers, next: end < p.nullifierCount ? end : null };
    return send(res, 200, body, nullifiers.length === q.limit ? "public, max-age=300" : "no-store");
  }

  return send(res, 404, { error: "not found" });
});

server.listen(cfg.port, () => {
  console.log(`indexer ${VERSION} for pool ${cfg.pool} on :${cfg.port}`);
  void loop();
});
