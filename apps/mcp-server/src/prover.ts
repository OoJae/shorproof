/**
 * Local ZK UltraHonk proving (noir_js witness + bb.js), the same code path as the browser wallet.
 * Private inputs never leave this process.
 *
 * Every data file is checked against src/pins.json: the compiled circuits (shipped in circuits/)
 * and the 2 MB CRS slice. The CRS is read from $SHORPROOF_CRS_DIR or ~/.cache/shorproof-mcp/crs,
 * which `shorproof-mcp setup` fills. bb.js never downloads anything itself, so no third party sees
 * when this machine proves.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { Noir } from "@noir-lang/noir_js";
import { bytesToHex, type Hex, type NoirInputs } from "@shorproof/sdk";
import pins from "./pins.json" with { type: "json" };

export type CircuitName = "swap" | "joinsplit" | "order" | "batch";
const HERE = dirname(fileURLToPath(import.meta.url));
export const CIRCUITS_DIR = join(HERE, "../circuits");

export const crsDir = (): string => process.env.SHORPROOF_CRS_DIR ?? join(homedir(), ".cache", "shorproof-mcp", "crs");
export const crsFiles = (dir = crsDir()) => ({
  g1: join(dir, `bn254_g1_${pins.crs.points}.dat`),
  g2: join(dir, "bn254_g2.dat"),
});

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

/** Throws unless the CRS slice is present and matches its pins. */
export function checkCrs(dir = crsDir()): { g1: Buffer; g2: Buffer } {
  const f = crsFiles(dir);
  if (!existsSync(f.g1) || !existsSync(f.g2)) throw new Error(`no proving setup in ${dir}: run \`shorproof-mcp setup\` first`);
  const g1 = readFileSync(f.g1);
  const g2 = readFileSync(f.g2);
  if (sha256(g1) !== pins.crs.g1Sha256 || sha256(g2) !== pins.crs.g2Sha256) throw new Error(`proving setup in ${dir} does not match its pinned hashes`);
  return { g1, g2 };
}

type CompiledCircuit = ConstructorParameters<typeof Noir>[0] & { bytecode: string };

export function loadCircuit(name: CircuitName): CompiledCircuit {
  const bytes = readFileSync(join(CIRCUITS_DIR, `${name}.json`));
  if (sha256(bytes) !== pins.circuits[name]) throw new Error(`circuits/${name}.json does not match its pinned hash`);
  return JSON.parse(bytes.toString("utf8")) as CompiledCircuit;
}

export interface Prover {
  prove(circuit: CircuitName, inputs: NoirInputs): Promise<{ proof: Hex; ms: number }>;
  close(): Promise<void>;
}

/** Barretenberg's log lines: to stderr, and only problems unless SHORPROOF_MCP_DEBUG is set. */
function bbLog(msg: string): void {
  if (process.env.SHORPROOF_MCP_DEBUG || /panic|abort|error|fail/i.test(msg)) process.stderr.write(`bb: ${msg}\n`);
}

export class LocalProver implements Prover {
  private api: Promise<Barretenberg> | null = null;
  private readonly circuits = new Map<CircuitName, { noir: Noir; backend: UltraHonkBackend }>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly threads = 4) {}

  private init(): Promise<Barretenberg> {
    if (!this.api) {
      this.api = (async () => {
        const { g1, g2 } = checkCrs();
        // With no logger, bb.js worker threads write their logs straight to fd 1, which in `serve` is
        // the MCP channel. With one, they post them here, and they go to stderr.
        const api = await Barretenberg.new({ threads: this.threads, skipSrsInit: true, logger: bbLog });
        await api.srsInitSrs({ pointsBuf: new Uint8Array(g1), numPoints: pins.crs.points, g2Point: new Uint8Array(g2) });
        return api;
      })();
      this.api.catch(() => (this.api = null));
    }
    return this.api;
  }

  private async circuit(name: CircuitName) {
    let c = this.circuits.get(name);
    if (!c) {
      const api = await this.init();
      const compiled = loadCircuit(name);
      c = { noir: new Noir(compiled), backend: new UltraHonkBackend(compiled.bytecode, api) };
      this.circuits.set(name, c);
    }
    return c;
  }

  /** One proof at a time: bb.js shares one WASM instance. */
  prove(name: CircuitName, inputs: NoirInputs): Promise<{ proof: Hex; ms: number }> {
    const run = this.queue.then(async () => {
      const c = await this.circuit(name);
      const t0 = Date.now();
      const { witness } = await c.noir.execute(inputs);
      const { proof } = await c.backend.generateProof(witness, { verifierTarget: "evm" });
      return { proof: bytesToHex(proof), ms: Date.now() - t0 };
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  async close(): Promise<void> {
    if (this.api) await (await this.api).destroy().catch(() => undefined);
    this.api = null;
    this.circuits.clear();
  }
}
