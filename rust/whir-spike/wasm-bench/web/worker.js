// One shape, `reps` runs. threads = 0: the single-threaded build (pkg/). threads = n > 0: the threaded
// build (pkg-mt/) with a rayon pool of n Web Workers, which needs a cross-origin-isolated page.
self.onmessage = async (e) => {
  const { cfg, reps, threads } = e.data;
  try {
    const dir = threads ? './pkg-mt/' : './pkg/';
    const pkg = await import(dir + 'whir_wasm_bench.js');
    const w = await pkg.default({ module_or_path: dir + 'whir_wasm_bench_bg.wasm' });
    if (threads) await pkg.initThreadPool(threads);
    for (let i = 0; i < reps; i++) {
      const r = JSON.parse(pkg.bench(cfg[0], cfg[1], cfg[2], cfg[3], cfg[4], i + 1));
      r.build = threads ? 'wasm-mt' : 'wasm-st';
      r.wasm_memory_mb = Math.round(w.memory.buffer.byteLength / 2 ** 20);
      self.postMessage({ type: 'run', r });
    }
    self.postMessage({ type: 'done' });
  } catch (err) {
    self.postMessage({ type: 'error', msg: String(err && err.stack || err) });
  }
};
