#!/usr/bin/env node
/**
 * Copy the compiled circuits the wallet proves into the app:
 *
 *   node scripts/sync-circuit.mjs <pool version, e.g. v2>
 *
 * The app must prove with exactly the circuits whose verifiers that pool uses. This records each
 * circuit's bytecode hash next to its verifier's hash in src/prover/circuits.json, plus the pool
 * version they belong to; the app refuses to start if that version isn't the pool it targets
 * (src/lib/config.ts). After changing a circuit, rebuild its verifier first
 * (circuits/scripts/build-verifier.sh), then rerun this.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../../..");
const sha = (b) => createHash("sha256").update(b).digest("hex");

const pool = process.argv[2];
if (!/^v\d+$/.test(pool ?? "")) {
  console.error("usage: sync-circuit.mjs <pool version, e.g. v2>");
  process.exit(1);
}
// Pool v1 proves only the joinsplit; v2 adds private swaps; v3 batch orders (order) and their
// cancels (batch, an unpriced settlement of one slot).
const names = pool === "v1" || pool === "v0" ? ["joinsplit"] : pool === "v2" ? ["joinsplit", "swap"] : ["joinsplit", "swap", "order", "batch"];
const verifierFile = { joinsplit: "JoinsplitVerifier", swap: "SwapVerifier", order: "OrderVerifier", batch: "BatchVerifier" };
// A v3 build can also run on Pool v2: its joinsplit and swap verifiers have the same bytecode as
// v2's (checked on chain 2026-12-13: equal code hashes), so the wallet can reach notes left there.
const alsoServes = pool === "v3" ? ["v2"] : [];

const out = join(HERE, "../public/circuits");
mkdirSync(out, { recursive: true });
const meta = { pool, ...(alsoServes.length ? { alsoServes } : {}) };
for (const name of names) {
  const circuit = JSON.parse(readFileSync(join(ROOT, `circuits/target/${name}.json`), "utf8"));
  const verifierSha = readFileSync(join(ROOT, `contracts/src/verifiers/generated/${verifierFile[name]}.sol.sha256`), "utf8")
    .trim()
    .split(/\s+/)[0];
  // debug_symbols/file_map are only read when witness generation fails, to name the failing
  // assertion; without them noir_js would mask the real error.
  const slim = {
    noir_version: circuit.noir_version,
    hash: circuit.hash,
    abi: circuit.abi,
    bytecode: circuit.bytecode,
    debug_symbols: circuit.debug_symbols,
    file_map: circuit.file_map,
  };
  writeFileSync(join(out, `${name}.json`), JSON.stringify(slim));
  meta[name] = { bytecodeSha256: sha(circuit.bytecode), noirVersion: circuit.noir_version, verifierSha256: verifierSha };
}
writeFileSync(join(HERE, "../src/prover/circuits.json"), JSON.stringify(meta, null, 2) + "\n");
console.log(`public/circuits/{${names.join(",")}}.json`, meta);
console.log("now run: node circuits/scripts/scrub-paths.mjs (strips absolute paths from file_map)");
