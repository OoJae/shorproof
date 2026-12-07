#!/usr/bin/env node
/**
 * Put bb.js's prover WASM in public/bb/ as plain files.
 *
 * bb.js's browser build embeds its WASM as `data:application/gzip;base64,…` URLs and fetch()es
 * them. Our CSP has `connect-src 'self' …` with no `data:`, so that fetch is blocked. Instead the
 * worker passes `wasmPath` and bb.js loads these same-origin files.
 *
 * The bytes come from the installed @aztec/bb.js (pinned in the lockfile), decoded from the same
 * modules bb.js would use by default. The threaded build is cross-checked against the separate
 * .wasm.gz file that bb.js ships for Node, so the two copies inside the package must agree.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "../public/bb");
const sha = (b) => createHash("sha256").update(b).digest("hex");

// Walk up from bb.js's entry point to its package root.
let pkg = dirname(createRequire(import.meta.url).resolve("@aztec/bb.js"));
while (!existsSync(join(pkg, "package.json")) || JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).name !== "@aztec/bb.js") {
  const up = dirname(pkg);
  if (up === pkg) throw new Error("could not find the @aztec/bb.js package root");
  pkg = up;
}
const version = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version;
const embedded = join(pkg, "dest/browser/barretenberg_wasm/fetch_code/browser");

async function decode(name) {
  const url = (await import(pathToFileURL(join(embedded, `${name}.js`)).href)).default;
  const prefix = "data:application/gzip;base64,";
  if (typeof url !== "string" || !url.startsWith(prefix)) throw new Error(`${name}.js is not a gzip data URL; bb.js changed its loader`);
  const buf = Buffer.from(url.slice(prefix.length), "base64");
  if (buf[0] !== 0x1f || buf[1] !== 0x8b) throw new Error(`${name}.js does not decode to gzip`);
  return buf;
}

const threads = await decode("barretenberg-threads");
const single = await decode("barretenberg");

const shipped = join(pkg, "dest/node/barretenberg_wasm/barretenberg-threads.wasm.gz");
if (existsSync(shipped) && !readFileSync(shipped).equals(threads)) {
  throw new Error("bb.js's embedded threaded WASM differs from its shipped .wasm.gz");
}

mkdirSync(OUT, { recursive: true });
// The worker passes wasmPath "bb/barretenberg.wasm.gz"; bb.js inserts "-threads" itself when
// SharedArrayBuffer is available.
writeFileSync(join(OUT, "barretenberg-threads.wasm.gz"), threads);
writeFileSync(join(OUT, "barretenberg.wasm.gz"), single);
console.log(`public/bb: bb.js ${version}`, {
  "barretenberg-threads.wasm.gz": { bytes: threads.length, sha256: sha(threads) },
  "barretenberg.wasm.gz": { bytes: single.length, sha256: sha(single) },
});
