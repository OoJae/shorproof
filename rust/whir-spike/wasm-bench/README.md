# whir-wasm-bench

This spike times one WHIR commit-and-open in the browser and natively, over BN254's scalar field with keccak Merkle trees. Results and conclusions are in [docs/spikes/WHIR.md](../../../docs/spikes/WHIR.md), under "Browser proving".

- **What it runs.** One commit to a 2^n-element vector, one opening at a point, and one verification. It calls the public API of the [WHIR reference implementation](https://github.com/WizardOfMenlo/whir), pinned to the commit measured natively in the spike doc. The settings match those native runs: stepping rate schedule, Johnson decoding, standard (non-ZK) mode.
- **Threads.** Both builds are single-threaded (no rayon), so the browser and native numbers compare directly.
- **Seeds.** Standard mode has no prover randomness, so one input always gives the same transcript and the same proof-of-work nonces. Each repetition therefore changes the input (seed 1, 2, …) so that grinding time and proof size are sampled.

## Build

The WebAssembly target needs a toolchain with `wasm32-unknown-unknown` installed (1.96 was used). The `wasm-bindgen` CLI must match the crate version pinned in `Cargo.toml` (0.2.129).

```bash
cargo build --release --bin native                                   # native, single-threaded
cargo build --release --lib --target wasm32-unknown-unknown
wasm-bindgen --target web --out-dir web/pkg target/wasm32-unknown-unknown/release/whir_wasm_bench.wasm
```

## Run

```bash
# native: <log2 size> <bits> <grinding bits> <log2 inverse rate> <fold> <reps> [first seed]
./target/release/native 17 128 20 5 3 5 > results/native.jsonl

# browser: serve web/ on localhost, then open the page and wait for the title to read "done".
python3 serve.py web 8765
#   http://127.0.0.1:8765/?reps=5                                   the five rate-1/64 shapes
#   http://127.0.0.1:8765/?reps=5&cfgs=17,128,20,5,3;17,128,20,4,3   any shapes: n,bits,pow,rate,fold
# The results are in window.__results; each shape runs in a fresh Web Worker.

python3 summarize.py results/browser-chrome.jsonl
```

`wasm_memory_mb` is the WebAssembly linear memory after each run. Linear memory never shrinks, so on a worker's first run it is that proof's peak.

The raw results in `results/` were measured on an Apple M5 (10 cores, 16 GB) with Chrome 159, on 2026-12-18.
