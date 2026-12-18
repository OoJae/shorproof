import init, { bench } from './pkg/whir_wasm_bench.js';
self.onmessage = async (e) => {
  const { cfg, reps } = e.data;
  try {
    const w = await init({ module_or_path: './pkg/whir_wasm_bench_bg.wasm' });
    for (let i = 0; i < reps; i++) {
      const r = JSON.parse(bench(cfg[0], cfg[1], cfg[2], cfg[3], cfg[4], i + 1));
      r.wasm_memory_mb = Math.round(w.memory.buffer.byteLength / 2 ** 20);
      self.postMessage({ type: 'run', r });
    }
    self.postMessage({ type: 'done' });
  } catch (err) {
    self.postMessage({ type: 'error', msg: String(err && err.stack || err) });
  }
};
