import type { NoirInputs } from "@shorproof/sdk";

export type ProverRequest = { id: number; kind: "warm" } | { id: number; kind: "prove"; inputs: NoirInputs };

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
