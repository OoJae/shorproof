// Makes `reps` proofs of one circuit, with seeds firstSeed, firstSeed + 1, … or fresh randomness (firstSeed 0).
// threads = 0: the single-threaded build (pkg/). threads = n > 0: the threaded build (pkg-mt/) with n Web Workers,
// which needs a cross-origin-isolated page. solve: noir_js solves the circuit from its inputs before every proof;
// otherwise the witness comes from `nargo execute`. The module, its memory and its threads are reused by later messages.
let pkg, wasm;
const get = async (url) => { const r = await fetch(url); if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`); return r; };
self.onmessage = async ({ data: { circuit, witness = circuit, threads, reps, firstSeed = 1, solve, keep, params = [128, 20, 6] } }) => {
  try {
    const t0 = performance.now();
    if (!wasm) {
      const dir = threads ? './pkg-mt/' : './pkg/';
      pkg = await import(dir + 'whir_circuit_prover.js');
      wasm = await pkg.default({ module_or_path: dir + 'whir_circuit_prover_bg.wasm' });
      if (threads) await pkg.initThreadPool(threads);
    }
    const prover = new pkg.Prover(await (await get(`./circuits/${circuit}.json`)).text(), ...params);
    let solver, inputs, gz;
    if (solve) {
      const { solver: make } = await import('./noir/noir.js');
      solver = await make(await (await get(`./circuits/${circuit}.program.json`)).json(),
        fetch('./noir/acvm_js_bg.wasm'), fetch('./noir/noirc_abi_wasm_bg.wasm'));
      inputs = await (await get(`./circuits/${witness}.inputs.json`)).json();
    } else gz = new Uint8Array(await (await get(`./circuits/${witness}.gz`)).arrayBuffer());
    const setup_ms = performance.now() - t0;
    for (let i = 0; i < reps; i++) {
      const seed = firstSeed ? firstSeed + i : undefined;
      const t1 = performance.now();
      if (solve) gz = await solver(inputs);
      const t2 = performance.now();
      const p = prover.prove(gz, seed);
      const t3 = performance.now();
      const { fill_ms, check_ms, prove_ms, verify_ms, proof_bytes, fixture } = p;
      p.free();
      self.postMessage({ type: 'run', fixture: keep ? fixture : undefined, r: {
        circuit, witness, threads, seed: seed ?? null, setup_ms, solve_ms: solve ? t2 - t1 : null, fill_ms, check_ms, prove_ms, verify_ms,
        total_ms: t3 - t1 - verify_ms, proof_bytes, wasm_memory_mb: Math.round(wasm.memory.buffer.byteLength / 2 ** 20),
      } });
    }
    prover.free();
    self.postMessage({ type: 'done' });
  } catch (e) {
    self.postMessage({ type: 'error', msg: `${e} ${e?.stack ?? ''}` });
  }
};
