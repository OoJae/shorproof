#!/usr/bin/env node
/**
 * Fetch the slice of the BN254 CRS the prover needs and pin it, so users load it from our own
 * origin instead of Aztec's CDN (which would see every new user's IP).
 *
 *   points  : src/prover/crs.json `points` (uncompressed G1, 64 bytes/point; bb.js only
 *             decompresses in 2^17-point blocks, so a small slice must be uncompressed)
 *   g2      : the 128-byte G2 point used by KZG
 *
 * First run writes the sha256 pins into src/prover/crs.json. Later runs refuse data that
 * doesn't match them. If ~/.bb-crs (the native bb cache) exists, its prefix is cross-checked.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PIN_FILE = join(HERE, "../src/prover/crs.json");
const OUT = join(HERE, "../public/crs");
const HOST = "https://crs.aztec-cdn.foundation";
const sha = (b) => createHash("sha256").update(b).digest("hex");

const pins = JSON.parse(readFileSync(PIN_FILE, "utf8"));
const g1Bytes = pins.points * 64;
const g1Out = join(OUT, `bn254_g1_${pins.points}.dat`);
const g2Out = join(OUT, "bn254_g2.dat");

// Already have pinned copies? Then there's nothing to download (keeps `pnpm build` offline).
if (pins.g1Sha256 && pins.g2Sha256 && existsSync(g1Out) && existsSync(g2Out)) {
  if (sha(readFileSync(g1Out)) === pins.g1Sha256 && sha(readFileSync(g2Out)) === pins.g2Sha256) {
    console.log("public/crs: up to date");
    process.exit(0);
  }
  console.log("public/crs: files differ from the pins, fetching again");
}

async function get(path, range) {
  const res = await fetch(`${HOST}/${path}`, range ? { headers: { Range: `bytes=0-${range - 1}` } } : {});
  if (!(res.ok || res.status === 206)) throw new Error(`${path}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (range && buf.length !== range) throw new Error(`${path}: got ${buf.length} bytes, wanted ${range}`);
  return buf;
}

const g1 = await get("g1.dat", g1Bytes);
const g2 = await get("g2.dat");
if (g2.length !== 128) throw new Error(`g2.dat is ${g2.length} bytes, expected 128`);

const local = join(homedir(), ".bb-crs/bn254_g1.dat");
if (existsSync(local)) {
  const l = readFileSync(local);
  const n = Math.min(l.length, g1.length);
  if (!l.subarray(0, n).equals(g1.subarray(0, n))) throw new Error("CDN G1 data differs from the native bb cache");
  console.log(`cross-checked ${n} bytes against ${local}`);
}

const got = { g1Sha256: sha(g1), g2Sha256: sha(g2) };
if (pins.g1Sha256 || pins.g2Sha256) {
  if (got.g1Sha256 !== pins.g1Sha256 || got.g2Sha256 !== pins.g2Sha256) {
    throw new Error(`CRS does not match the pins in src/prover/crs.json:\n${JSON.stringify(got, null, 2)}`);
  }
} else {
  writeFileSync(PIN_FILE, JSON.stringify({ ...pins, ...got }, null, 2) + "\n");
  console.log("pinned new CRS hashes in src/prover/crs.json (commit them)");
}
mkdirSync(OUT, { recursive: true });
writeFileSync(g1Out, g1);
writeFileSync(g2Out, g2);
console.log(`public/crs: ${pins.points} G1 points (${g1.length} B), G2 (128 B)`, got);
