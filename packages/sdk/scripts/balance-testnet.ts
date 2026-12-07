/**
 * Private balance of the testnet e2e wallet, found the way a real wallet will: download
 * every leaf and nullifier from an indexer, decrypt locally, then confirm the rebuilt root
 * is one the Pool knows. The only chain call is `isKnownRoot(root)`, a public value.
 *
 *   pnpm --filter @shorproof/indexer start                 (in another terminal)
 *   pnpm --filter @shorproof/sdk balance:testnet [indexerUrl]
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, http } from "viem";
import { robinhoodTestnet } from "@shorproof/chain";
import {
  NoteScanner,
  balances,
  deriveKeys,
  hexToBytes,
  kemKeyPairFromSeed,
  poolAbi,
  syncFromIndexer,
} from "../src/index";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const KEYFILE = join(ROOT, "keystore/testnet-e2e-note-keys.json");
const INDEXER = process.argv[2] ?? process.env.INDEXER_URL ?? "http://localhost:8788";

if (!existsSync(KEYFILE)) throw new Error(`no note keys at ${KEYFILE}; run e2e:testnet first`);
const k = JSON.parse(readFileSync(KEYFILE, "utf8")) as { sk: string; kemSeed: string };
const spend = deriveKeys(BigInt(k.sk));
const kem = kemKeyPairFromSeed(hexToBytes(k.kemSeed));

const scanner = new NoteScanner({ npk: spend.npk, nk: spend.nk, kemSecretKey: kem.secretKey });
const spent = new Set<bigint>();
const t0 = performance.now();
const { info } = await syncFromIndexer(INDEXER, scanner, spent);
const ms = Math.round(performance.now() - t0);

const pub = createPublicClient({ chain: robinhoodTestnet, transport: http() });
const known = await pub.readContract({ address: info.pool, abi: poolAbi, functionName: "isKnownRoot", args: [scanner.tree.root()] });

const unspent = scanner.unspent(spent);
console.log(`scanned ${info.leafCount} leaves and ${info.nullifierCount} nullifiers in ${ms} ms (block ${info.syncedBlock})`);
console.log(`root known to the Pool: ${known}`);
console.log(`notes ever received: ${scanner.owned().length}; unspent with value: ${unspent.length}`);
for (const [asset, raw] of balances(unspent)) console.log(`  ${asset}: ${Number(raw) / 1e18}`);
if (!known) process.exitCode = 1;
