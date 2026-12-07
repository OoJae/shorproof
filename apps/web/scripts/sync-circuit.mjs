#!/usr/bin/env node
/**
 * Copy the compiled joinsplit circuit into the app. The app must prove with exactly the circuit
 * whose verifier is deployed. This records the bytecode hash next to the verifier's hash in
 * src/prover/circuits.json, so any change to either shows up in review. After changing the
 * circuit, rebuild the verifier first (circuits/scripts/build-verifier.sh), then rerun this.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../../..");
const sha = (b) => createHash("sha256").update(b).digest("hex");

const circuit = JSON.parse(readFileSync(join(ROOT, "circuits/target/joinsplit.json"), "utf8"));
const verifierSha = readFileSync(join(ROOT, "contracts/src/verifiers/generated/JoinsplitVerifier.sol.sha256"), "utf8").trim().split(/\s+/)[0];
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
const out = join(HERE, "../public/circuits");
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "joinsplit.json"), JSON.stringify(slim));
const meta = { joinsplit: { bytecodeSha256: sha(circuit.bytecode), noirVersion: circuit.noir_version, verifierSha256: verifierSha } };
writeFileSync(join(HERE, "../src/prover/circuits.json"), JSON.stringify(meta, null, 2) + "\n");
console.log("public/circuits/joinsplit.json", meta);
