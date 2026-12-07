/**
 * Browser proving spike: prove the joinsplit circuit with bb.js (WASM) from a fixed witness,
 * single-threaded and multi-threaded, then verify. Results land on window.spikeResult.
 */
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";

type Run = { threads: number; initMs: number; proveMs: number; proveWarmMs: number; verifyMs: number; ok: boolean; proofBytes: number; publicInputs: string[]; proofHex: string };

const out = document.querySelector("#out")!;
const log = (s: string) => (out.textContent += s + "\n");
const hex = (b: Uint8Array) => "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

async function run(threads: number, bytecode: string, witness: Uint8Array): Promise<Run> {
  const t0 = performance.now();
  const api = await Barretenberg.new({ threads });
  const backend = new UltraHonkBackend(bytecode, api);
  const t1 = performance.now();
  const proof = await backend.generateProof(witness, { verifierTarget: "evm" });
  const t2 = performance.now();
  const ok = await backend.verifyProof(proof, { verifierTarget: "evm" });
  const t3 = performance.now();
  await backend.generateProof(witness, { verifierTarget: "evm" });
  const t4 = performance.now();
  await api.destroy();
  const r = {
    threads,
    initMs: Math.round(t1 - t0),
    proveMs: Math.round(t2 - t1),
    verifyMs: Math.round(t3 - t2),
    proveWarmMs: Math.round(t4 - t3),
    ok,
    proofBytes: proof.proof.length,
    publicInputs: proof.publicInputs,
    proofHex: hex(proof.proof),
  };
  log(`threads=${threads} init=${r.initMs}ms prove=${r.proveMs}ms warm=${r.proveWarmMs}ms verify=${r.verifyMs}ms ok=${ok}`);
  return r;
}

(window as unknown as { runSpike: () => Promise<unknown> }).runSpike = async () => {
  const circuit = (await (await fetch("/circuit.json")).json()) as { bytecode: string };
  const witness = new Uint8Array(await (await fetch("/witness.gz")).arrayBuffer());
  const cores = navigator.hardwareConcurrency;
  log(`crossOriginIsolated=${crossOriginIsolated} cores=${cores}`);
  const results: Run[] = [];
  for (const threads of [1, Math.min(cores, 16)]) results.push(await run(threads, circuit.bytecode, witness));
  const res = { crossOriginIsolated, cores, userAgent: navigator.userAgent, results };
  (window as unknown as { spikeResult: unknown }).spikeResult = res;
  return res;
};
