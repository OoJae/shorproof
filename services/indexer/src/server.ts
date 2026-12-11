/**
 * Shorproof indexer (testnet). Follows one Pool's leaf and nullifier events (Pool v0–v2:
 * Shielded, Transacted, Swapped; Pool v3 also OrderPlaced and BatchSettled) and serves the same
 * public data to everyone (API in src/app.ts).
 *
 * Wallets download everything and decrypt locally (packages/sdk `syncFromIndexer`), so the
 * indexer never learns which notes are whose. Privacy: no request logging of any kind; it
 * logs only sync progress.
 *
 *   pnpm --filter @shorproof/indexer start      (reads the repo-root .env if present)
 *
 * Settings: src/config.ts. In Docker: services/indexer/Dockerfile.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, http, type PublicClient } from "viem";
import { robinhoodTestnet } from "@shorproof/chain";
import { createIndexerServer, VERSION } from "./app";
import { loadConfig } from "./config";
import { PoolState, type Snapshot } from "./state";
import { Syncer } from "./sync";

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

const server = createIndexerServer(syncer, cfg);

// `docker stop` sends SIGTERM; as PID 1, node ignores it unless handled. Keep the published state.
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => {
    try {
      saveSnapshot(syncer.state);
    } catch (e) {
      console.error(`snapshot not saved: ${(e as Error).message}`);
    }
    server.close();
    process.exit(0);
  });
}

server.listen(cfg.port, () => {
  console.log(`indexer ${VERSION} for pool ${cfg.poolVersion} ${cfg.pool} (from block ${cfg.deployBlock}) on :${cfg.port}`);
  void loop();
});
