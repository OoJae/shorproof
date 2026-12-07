#!/usr/bin/env node
/**
 * Strip machine-specific absolute paths from the compiled circuits we ship, then refresh the hash pins.
 *
 *   node circuits/scripts/scrub-paths.mjs
 *
 * nargo records every source file's absolute path in `file_map`. That is debug info only (it names the
 * failing assertion when witness generation fails); the bytecode, and so the proofs and verifiers, don't
 * depend on it. Paths under the repo become repo-relative and paths under $HOME (nargo's dependency cache)
 * start with `~/`. The MCP server and relayer pin each file's sha256 in src/pins.json, so those pins are
 * rewritten here; the wallet pins only the bytecode (apps/web/src/prover/circuits.json), which is unchanged.
 * Run it after copying freshly compiled circuits into any of the directories below.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const HOME = homedir();
const sha = (b) => createHash("sha256").update(b).digest("hex");
/** How a path appears inside a JSON string. */
const inJson = (s) => JSON.stringify(s).slice(1, -1);

const TARGETS = [
  { dir: "apps/web/public/circuits" },
  { dir: "apps/mcp-server/circuits", pins: "apps/mcp-server/src/pins.json" },
  { dir: "services/relayer/circuits", pins: "services/relayer/src/pins.json" },
];

export function scrub(text, root = ROOT, home = HOME) {
  return text.split(inJson(`${root}/`)).join("").split(inJson(`${home}/`)).join("~/");
}

for (const { dir, pins } of TARGETS) {
  const abs = join(ROOT, dir);
  if (!existsSync(abs)) continue;
  const pinFile = pins && join(ROOT, pins);
  const pinData = pinFile && JSON.parse(readFileSync(pinFile, "utf8"));
  for (const f of readdirSync(abs).filter((f) => f.endsWith(".json"))) {
    const before = readFileSync(join(abs, f), "utf8");
    const after = scrub(before);
    if (after !== before) {
      JSON.parse(after); // still valid JSON
      writeFileSync(join(abs, f), after);
      console.log(`scrubbed ${dir}/${f}`);
    }
    const name = f.replace(/\.json$/, "");
    if (pinData?.circuits && name in pinData.circuits) pinData.circuits[name] = sha(after);
  }
  if (pinFile) writeFileSync(pinFile, JSON.stringify(pinData, null, 2) + "\n");
}
