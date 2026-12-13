import type { NoirInputs } from "@shorproof/sdk";

/** The circuits the app can prove, each pinned in circuits.json and served from public/circuits/. */
export type CircuitName = "joinsplit" | "swap" | "order" | "batch";

export type ProverRequest =
  | { id: number; kind: "warm" }
  | { id: number; kind: "prove"; circuit: CircuitName; inputs: NoirInputs };

export type ProverResponse =
  | { id: number; kind: "warm"; threads: number; ms: number }
  | {
      id: number;
      kind: "proof";
      proof: Uint8Array;
      publicInputs: string[];
      witnessMs: number;
      proveMs: number;
      threads: number;
    }
  | { id: number; kind: "error"; error: string };
