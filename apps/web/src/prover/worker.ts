/// <reference lib="webworker" />
/**
 * The prover runs here, off the main thread: noir_js computes the witness from the private
 * inputs, and bb.js (WASM) proves it with ZK UltraHonk. Secrets never leave this browser.
 *
 * Every byte the prover loads comes from our own origin. Data is checked against pinned hashes:
 *   - the compiled circuit (public/circuits/joinsplit.json; hash in circuits.json);
 *   - the BN254 CRS slice (public/crs/; hashes in crs.json).
 * Code (the bb.js and Noir WASM) comes from the lockfile-pinned npm packages, like the JS bundle.
 * bb.js would otherwise download ~20 MB of setup data from Aztec's CDN on a first visit, showing
 * every new user's IP to a third party. We skip its loader and hand it 2 MB of uncompressed
 * points ourselves (bb.js only decompresses in 4 MB blocks).
 */
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { Noir } from "@noir-lang/noir_js";
import initACVM from "@noir-lang/acvm_js";
import initNoirC from "@noir-lang/noirc_abi";
import acvmWasm from "@noir-lang/acvm_js/web/acvm_js_bg.wasm?url";
import noircWasm from "@noir-lang/noirc_abi/web/noirc_abi_wasm_bg.wasm?url";
import crs from "./crs.json";
import circuits from "./circuits.json";
import type { ProverRequest, ProverResponse } from "./protocol";

declare const self: DedicatedWorkerGlobalScope;

type CompiledCircuit = ConstructorParameters<typeof Noir>[0] & { noir_version: string };

const asset = (path: string) => new URL(`${import.meta.env.BASE_URL}${path}`, self.location.origin).toString();

async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function fetchChecked(path: string, sha: string): Promise<ArrayBuffer> {
  const res = await fetch(asset(path));
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  if ((await sha256Hex(buf)) !== sha) throw new Error(`${path} does not match its pinned hash`);
  return buf;
}

interface Ready {
  noir: Noir;
  backend: UltraHonkBackend;
  threads: number;
}

let ready: Promise<Ready> | null = null;

async function init(): Promise<Ready> {
  const [circuitRes, g1, g2] = await Promise.all([
    fetch(asset("circuits/joinsplit.json")).then((r) => {
      if (!r.ok) throw new Error(`circuit: HTTP ${r.status}`);
      return r.json() as Promise<CompiledCircuit>;
    }),
    fetchChecked(`crs/bn254_g1_${crs.points}.dat`, crs.g1Sha256),
    fetchChecked("crs/bn254_g2.dat", crs.g2Sha256),
  ]);
  if ((await sha256Hex(new TextEncoder().encode(circuitRes.bytecode))) !== circuits.joinsplit.bytecodeSha256) {
    throw new Error("circuit bytecode does not match its pinned hash");
  }
  await Promise.all([initACVM({ module_or_path: fetch(acvmWasm) }), initNoirC({ module_or_path: fetch(noircWasm) })]);

  // Threads need SharedArrayBuffer, which only cross-origin-isolated pages get.
  const threads = self.crossOriginIsolated ? Math.max(1, Math.min(navigator.hardwareConcurrency || 4, 16)) : 1;
  // bb.js would fetch its WASM from an embedded data: URL, which our CSP blocks; load the same
  // bytes from public/bb/ (scripts/sync-bb-wasm.mjs). bb.js adds "-threads" to the name itself.
  const api = await Barretenberg.new({ threads, skipSrsInit: true, wasmPath: asset("bb/barretenberg.wasm.gz") });
  await api.srsInitSrs({ pointsBuf: new Uint8Array(g1), numPoints: crs.points, g2Point: new Uint8Array(g2) });
  return {
    noir: new Noir(circuitRes),
    backend: new UltraHonkBackend(circuitRes.bytecode, api),
    threads,
  };
}

function warm(): Promise<Ready> {
  if (!ready) {
    ready = init();
    ready.catch(() => {
      ready = null; // let the next request retry
    });
  }
  return ready;
}

function reply(msg: ProverResponse, transfer: Transferable[] = []) {
  self.postMessage(msg, transfer);
}

self.onmessage = async (ev: MessageEvent<ProverRequest>) => {
  const req = ev.data;
  try {
    if (req.kind === "warm") {
      const t0 = performance.now();
      const r = await warm();
      reply({ id: req.id, kind: "warm", threads: r.threads, ms: Math.round(performance.now() - t0) });
      return;
    }
    const r = await warm();
    const t0 = performance.now();
    const { witness } = await r.noir.execute(req.inputs);
    const t1 = performance.now();
    const proof = await r.backend.generateProof(witness, { verifierTarget: "evm" });
    const t2 = performance.now();
    reply(
      {
        id: req.id,
        kind: "proof",
        proof: proof.proof,
        publicInputs: proof.publicInputs,
        witnessMs: Math.round(t1 - t0),
        proveMs: Math.round(t2 - t1),
        threads: r.threads,
      },
      [proof.proof.buffer],
    );
  } catch (e) {
    reply({ id: req.id, kind: "error", error: e instanceof Error ? e.message : String(e) });
  }
};
