/**
 * Proves circuits/batch for the solver (noir_js witness + bb.js UltraHonk, EVM target with ZK),
 * the same path as the wallet and the MCP server. The compiled circuit is checked against its
 * pinned hash; the CRS comes from bb.js's cache (~/.bb-crs), downloaded once if missing.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { Noir } from "@noir-lang/noir_js";
import { bytesToHex, type Hex, type NoirInputs } from "@shorproof/sdk";
import pins from "./pins.json" with { type: "json" };
import type { BatchProver } from "./solver";

type CompiledCircuit = ConstructorParameters<typeof Noir>[0] & { bytecode: string };

/**
 * circuits/batch has 13,935 gates, so 2^15 points would cover it. We ask for 2^17: on Alpine (musl)
 * bb.js can't run its glibc `bb` binary and falls back to WASM, and bb.js 5.3.0's WASM path rejects a
 * freshly downloaded CRS that isn't a whole number of 2^17-point (4 MB) blocks.
 */
const SRS_POINTS = 131_072;

export function loadBatchCircuit(path: string): CompiledCircuit {
  const bytes = readFileSync(path);
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== pins.circuits.batch) throw new Error(`${path} does not match its pinned hash (rebuild the pin with the verifier)`);
  return JSON.parse(bytes.toString("utf8")) as CompiledCircuit;
}

export class BbBatchProver implements BatchProver {
  private ready: Promise<{ api: Barretenberg; noir: Noir; backend: UltraHonkBackend }> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly circuitPath: string,
    private readonly threads = 4,
  ) {}

  private init() {
    if (!this.ready) {
      this.ready = (async () => {
        const circuit = loadBatchCircuit(this.circuitPath);
        const api = await Barretenberg.new({ threads: this.threads, srsSize: SRS_POINTS, logger: () => undefined });
        return { api, noir: new Noir(circuit), backend: new UltraHonkBackend(circuit.bytecode, api) };
      })();
      this.ready.catch(() => (this.ready = null));
    }
    return this.ready;
  }

  prove(inputs: NoirInputs): Promise<Hex> {
    const run = this.queue.then(async () => {
      const { noir, backend } = await this.init();
      const { witness } = await noir.execute(inputs);
      const { proof } = await backend.generateProof(witness, { verifierTarget: "evm" });
      return bytesToHex(proof);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Verify with the same verification key (tests). */
  async verify(proof: Hex, publicInputs: bigint[]): Promise<boolean> {
    const { backend } = await this.init();
    const hex = (x: bigint) => `0x${x.toString(16).padStart(64, "0")}`;
    return backend.verifyProof(
      { proof: Uint8Array.from(Buffer.from(proof.slice(2), "hex")), publicInputs: publicInputs.map(hex) },
      { verifierTarget: "evm" },
    );
  }

  async close(): Promise<void> {
    if (this.ready) await (await this.ready).api.destroy().catch(() => undefined);
    this.ready = null;
  }
}
