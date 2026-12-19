// Makes `reps` proofs of one circuit, with seeds firstSeed, firstSeed + 1, … or fresh randomness (firstSeed 0).
// threads = 0: the single-threaded build (pkg/). threads = n > 0: the threaded build (pkg-mt/) with n Web Workers,
// which needs a cross-origin-isolated page. solve: noir_js solves the circuit from its inputs before every proof;
// otherwise the witness comes from `nargo execute`. The module, its memory, its threads and the circuits it has loaded
// are reused by later messages. files: { url: ArrayBuffer } that the page has already downloaded.
let pkg, wasm, have = {};
const loaded = new Map();
const get = async (url) => {
  if (have[url]) return new Response(have[url], { headers: { 'Content-Type': url.endsWith('.wasm') ? 'application/wasm' : 'application/json' } });
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r;
};
const hex = (buffer) => Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
async function load(circuit, witness, solve, params) {
  const prover = new pkg.Prover(await (await get(`./circuits/${circuit}.json`)).text(), ...params);
  if (!solve) {
    const gz = new Uint8Array(await (await get(`./circuits/${witness}.gz`)).arrayBuffer());
    return { prover, witnessOf: () => gz };
  }
  const { solver } = await import('./noir/noir.js');
  const run = await solver(await (await get(`./circuits/${circuit}.program.json`)).json(),
    get('./noir/acvm_js_bg.wasm'), get('./noir/noirc_abi_wasm_bg.wasm'));
  const inputs = await (await get(`./circuits/${witness}.inputs.json`)).json();
  return { prover, witnessOf: () => run(inputs) };
}
self.onmessage = async ({ data: { circuit, witness = circuit, threads, reps, firstSeed = 1, solve, keep, files, params = [128, 20, 6] } }) => {
  try {
    const t0 = performance.now();
    if (files) have = files;
    if (!wasm) {
      const dir = threads ? './pkg-mt/' : './pkg/';
      pkg = await import(dir + 'whir_circuit_prover.js');
      wasm = await pkg.default({ module_or_path: get(dir + 'whir_circuit_prover_bg.wasm') });
      if (threads) await pkg.initThreadPool(threads);
    }
    const key = [circuit, witness, solve, params].join();
    if (!loaded.has(key)) loaded.set(key, await load(circuit, witness, solve, params));
    const { prover, witnessOf } = loaded.get(key);
    const setup_ms = performance.now() - t0;
    for (let i = 0; i < reps; i++) {
      const seed = firstSeed ? firstSeed + i : undefined;
      const t1 = performance.now();
      const gz = await witnessOf();
      const t2 = performance.now();
      const p = prover.prove(gz, seed);
      const t3 = performance.now();
      const { fill_ms, check_ms, prove_ms, verify_ms, proof_bytes, fixture } = p;
      p.free();
      const sha256 = crypto.subtle ? hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(fixture))) : null; // the same as the native program's file
      self.postMessage({ type: 'run', fixture: keep ? fixture : undefined, r: {
        circuit, witness, threads, seed: seed ?? null, setup_ms, solve_ms: solve ? t2 - t1 : null, fill_ms, check_ms, prove_ms, verify_ms,
        total_ms: t3 - t1 - verify_ms, proof_bytes, sha256, wasm_memory_mb: Math.round(wasm.memory.buffer.byteLength / 2 ** 20),
      } });
    }
    self.postMessage({ type: 'done' });
  } catch (e) {
    self.postMessage({ type: 'error', msg: `${e} ${e?.stack ?? ''}` });
  }
};
