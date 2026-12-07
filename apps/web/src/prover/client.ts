import type { NoirInputs } from "@shorproof/sdk";
import type { CircuitName, ProverRequest, ProverResponse } from "./protocol";

export interface ProofResult {
  proof: Uint8Array;
  publicInputs: bigint[];
  witnessMs: number;
  proveMs: number;
  threads: number;
}

type Pending = { resolve: (r: ProverResponse) => void };
type Unsent = ProverRequest extends infer R ? (R extends unknown ? Omit<R, "id"> : never) : never;

/** One long-lived prover worker. `warm()` early so the first proof doesn't pay the setup cost. */
class Prover {
  private worker: Worker | null = null;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private warmed: Promise<{ threads: number; ms: number }> | null = null;

  private get w(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module", name: "shorproof-prover" });
      this.worker.onmessage = (ev: MessageEvent<ProverResponse>) => {
        const p = this.pending.get(ev.data.id);
        if (p) {
          this.pending.delete(ev.data.id);
          p.resolve(ev.data);
        }
      };
      this.worker.onerror = (ev) => {
        for (const [, p] of this.pending) p.resolve({ id: -1, kind: "error", error: ev.message || "prover crashed" });
        this.pending.clear();
        this.worker = null;
        this.warmed = null;
      };
    }
    return this.worker;
  }

  private call(req: Unsent): Promise<ProverResponse> {
    const id = ++this.seq;
    return new Promise((resolve) => {
      this.pending.set(id, { resolve });
      this.w.postMessage({ ...req, id } as ProverRequest);
    });
  }

  warm(): Promise<{ threads: number; ms: number }> {
    if (!this.warmed) {
      this.warmed = this.call({ kind: "warm" }).then((r) => {
        if (r.kind === "error") {
          this.warmed = null;
          throw new Error(r.error);
        }
        if (r.kind !== "warm") throw new Error("unexpected prover reply");
        return { threads: r.threads, ms: r.ms };
      });
    }
    return this.warmed;
  }

  async prove(circuit: CircuitName, inputs: NoirInputs): Promise<ProofResult> {
    const r = await this.call({ kind: "prove", circuit, inputs });
    if (r.kind === "error") throw new Error(`proving failed: ${r.error}`);
    if (r.kind !== "proof") throw new Error("unexpected prover reply");
    return {
      proof: r.proof,
      publicInputs: r.publicInputs.map((x) => BigInt(x)),
      witnessMs: r.witnessMs,
      proveMs: r.proveMs,
      threads: r.threads,
    };
  }
}

export const prover = new Prover();
