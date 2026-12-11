/**
 * The indexer's HTTP API. Every client gets the same public data:
 *
 *   GET /info                       pool, version, counts, root and synced block
 *   GET /leaves?from=0&limit=500    every leaf in tree order, in the SDK's `LeafWire` format
 *   GET /nullifiers?from=0&limit=5000
 *   GET /health                     200 while syncing normally, 503 when stale
 *
 * Only published data is served: state whose root matched `Pool.currentRoot()`. There is no
 * request logging of any kind. Behind nginx the API can sit under a path prefix that nginx
 * strips (relay.shorproof.dev/indexer/ in production); the server itself has no prefix.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import { INDEXER_LIMITS, type IndexerInfo, type LeavesPage, type NullifiersPage } from "@shorproof/sdk";
import type { IndexerConfig } from "./config";
import { hex32, leafToWire, pageParams } from "./state";
import type { Syncer } from "./sync";

export const VERSION = "0.3.0";
/** /info says `stale` (and /health fails) when the last good sync is older than this. */
export const STALE_MS = 60_000;

export function info(syncer: Syncer, cfg: IndexerConfig, now = Date.now()): IndexerInfo & { stale: boolean } {
  const p = syncer.state.published;
  return {
    version: VERSION,
    chainId: cfg.chainId,
    pool: cfg.pool,
    poolVersion: cfg.poolVersion,
    batch: cfg.batch,
    deployBlock: cfg.deployBlock.toString(),
    syncedBlock: p.syncedBlock.toString(),
    leafCount: p.leafCount,
    nullifierCount: p.nullifierCount,
    root: hex32(p.root),
    stale: now - syncer.lastSuccess > STALE_MS,
  };
}

export function createIndexerServer(syncer: Syncer, cfg: IndexerConfig): Server {
  const cors = { "access-control-allow-origin": cfg.allowedOrigin };

  function send(res: ServerResponse, status: number, body: unknown, cache = "no-store") {
    res.writeHead(status, {
      ...cors,
      "content-type": "application/json",
      "cache-control": cache,
      "x-content-type-options": "nosniff",
    });
    res.end(JSON.stringify(body));
  }

  return createServer((req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...cors, "access-control-allow-methods": "GET", "access-control-max-age": "86400" });
      return res.end();
    }
    if (req.method !== "GET") return send(res, 405, { error: "GET only" });
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://indexer");
    } catch {
      return send(res, 400, { error: "bad url" });
    }
    const st = syncer.state;
    const p = st.published;

    if (url.pathname === "/info" || url.pathname === "/") return send(res, 200, info(syncer, cfg));

    if (url.pathname === "/health") {
      const i = info(syncer, cfg);
      return send(res, i.stale ? 503 : 200, { ok: !i.stale, syncedBlock: i.syncedBlock });
    }

    if (url.pathname === "/leaves") {
      const q = pageParams(url, INDEXER_LIMITS.leavesPerPage);
      if (!q) return send(res, 400, { error: "from and limit must be non-negative integers" });
      const end = Math.min(q.from + q.limit, p.leafCount);
      const leaves = st.leaves.slice(q.from, end).map(leafToWire);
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
}
