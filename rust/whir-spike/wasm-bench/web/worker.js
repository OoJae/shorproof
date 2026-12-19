// One shape, `reps` runs on seeds firstSeed, firstSeed + 1, … threads = 0: the single-threaded build (pkg/).
// threads = n > 0: the threaded build (pkg-mt/) with a rayon pool of n Web Workers, which needs a
// cross-origin-isolated page. `wasm`: the module's bytes, if the page has already downloaded them.
// `maxPages`: a lower maximum for the shared memory than the build's 4 GB, in 64 KB pages.
// The module, its memory and its thread pool are set up by the first message and reused by later ones.
let pkg, w;
self.onmessage = async (e) => {
  const { cfg, reps, threads, firstSeed = 1, wasm, maxPages } = e.data;
  try {
    if (!w) {
      const dir = threads ? './pkg-mt/' : './pkg/';
      pkg = await import(dir + 'whir_wasm_bench.js');
      const memory = threads && maxPages ? new WebAssembly.Memory({ initial: 18, maximum: maxPages, shared: true }) : undefined;
      const exports = await pkg.default({ module_or_path: wasm || dir + 'whir_wasm_bench_bg.wasm', memory });
      if (threads) await pkg.initThreadPool(threads);
      w = exports;
    }
    for (let i = 0; i < reps; i++) {
      const r = JSON.parse(pkg.bench(cfg[0], cfg[1], cfg[2], cfg[3], cfg[4], firstSeed + i));
      r.build = threads ? 'wasm-mt' : 'wasm-st';
      r.wasm_memory_mb = Math.round(w.memory.buffer.byteLength / 2 ** 20);
      self.postMessage({ type: 'run', r });
    }
    self.postMessage({ type: 'done' });
  } catch (err) {
    self.postMessage({ type: 'error', msg: String(err) + ' ' + String(err && err.stack || '') });
  }
};
