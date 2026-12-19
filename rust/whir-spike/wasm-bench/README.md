# whir-wasm-bench

This spike times one WHIR commit-and-open in the browser and natively, over BN254's scalar field with keccak Merkle trees. Results and conclusions are in [docs/spikes/WHIR.md](../../../docs/spikes/WHIR.md), under "Browser proving".

- **What it runs.** One commit to a 2^n-element vector, one opening at a point, and one verification. It calls the public API of the [WHIR reference implementation](https://github.com/WizardOfMenlo/whir), pinned to the commit measured natively in the spike doc. The settings match those native runs: stepping rate schedule, Johnson decoding, standard (non-ZK) mode.
- **Threads.** The default builds are single-threaded (no rayon). The `parallel` feature turns rayon on, natively and in the browser, where the pool runs on Web Workers that share one memory ([wasm-bindgen-rayon](https://github.com/RReverser/wasm-bindgen-rayon)).
- **Proof digest.** Each result carries an FNV-1a hash of the proof bytes. For a given shape and seed it must be the same in every build and at every thread count.
- **Seeds.** Standard mode has no prover randomness, so one input always gives the same transcript and the same proof-of-work nonces. Each repetition therefore changes the input (seed 1, 2, …) so that grinding time and proof size are sampled.

## Build

The WebAssembly target needs a toolchain with `wasm32-unknown-unknown` installed (1.96 was used). The `wasm-bindgen` CLI must match the crate version pinned in `Cargo.toml` (0.2.129).

```bash
cargo build --release --bin native                                   # native, single-threaded
cargo build --release --lib --target wasm32-unknown-unknown
wasm-bindgen --target web --out-dir web/pkg target/wasm32-unknown-unknown/release/whir_wasm_bench.wasm
```

### Multi-threaded

```bash
CARGO_TARGET_DIR=target-mt cargo build --release --bin native --features parallel   # native, all cores

# WebAssembly: std has to be rebuilt with atomics, which needs a nightly toolchain with rust-src.
rustup toolchain install nightly-2026-12-18 --profile minimal --component rust-src --target wasm32-unknown-unknown
RUSTFLAGS='-C target-feature=+atomics,+bulk-memory -C link-arg=--shared-memory -C link-arg=--import-memory -C link-arg=--max-memory=4294967296 -C link-arg=--export=__wasm_init_tls -C link-arg=--export=__tls_size -C link-arg=--export=__tls_align -C link-arg=--export=__tls_base -C link-arg=--export=__heap_base' \
  CARGO_TARGET_DIR=target-mt cargo +nightly-2026-12-18 build --release --lib --target wasm32-unknown-unknown --features parallel -Z build-std=panic_abort,std
wasm-bindgen --target web --out-dir web/pkg-mt target-mt/wasm32-unknown-unknown/release/whir_wasm_bench.wasm
grep -c 'shared:true' web/pkg-mt/whir_wasm_bench.js   # must not be 0
```

The linker flags are needed. With only `+atomics,+bulk-memory` (the wasm-bindgen-rayon README's flags), this nightly still compiles, but the module's memory isn't shared, so threads can't work.

## Run

```bash
# native: <log2 size> <bits> <grinding bits> <log2 inverse rate> <fold> <reps> [first seed]
./target/release/native 17 128 20 5 3 5 > results/native.jsonl
RAYON_NUM_THREADS=4 ./target-mt/release/native 17 128 20 5 3 5       # threaded build, limited to 4 threads

# browser: serve web/ on localhost, then open the page and wait for the title to read "done".
python3 serve.py web 8765
#   http://127.0.0.1:8765/?reps=5                                   the five rate-1/64 shapes
#   http://127.0.0.1:8765/?reps=5&cfgs=17,128,20,5,3;17,128,20,4,3   any shapes: n,bits,pow,rate,fold
#   http://127.0.0.1:8765/?reps=5&threads=0,4,10&cfgs=17,128,20,5,3  thread counts: 0 = single-threaded build, n = threaded build
# serve.py sends the cross-origin isolation headers (COOP/COEP) that shared memory requires.
# The results are in window.__results; each shape runs in a fresh Web Worker.

python3 summarize.py results/browser-chrome.jsonl
```

### On a phone

`web/phone.html` is a page for phones: it downloads the module once, runs a quick check, then runs 25 threaded proofs through one worker that keeps its memory and thread pool. It continues by itself if the browser kills the tab, and resends results after a dropped connection. `?reuse=0` uses a fresh worker and a page reload for every proof instead. `serve.py` saves the results as they arrive.

```bash
python3 serve.py web 8765 127.0.0.1 results/phone-events.jsonl
# Put an HTTPS address in front of it, for example: cloudflared tunnel --url http://127.0.0.1:8765
# and open https://<address>/phone.html on the phone. That address is public while the tunnel runs.
```

Build with `--remap-path-prefix=$HOME=~` added to `RUSTFLAGS` first. Otherwise the module's panic messages contain the path of your home folder.

HTTPS is required: threads need it, and over plain http the iPhone tested ran WebAssembly about 27 times slower.

`wasm_memory_mb` is the WebAssembly linear memory after each run. Linear memory never shrinks, so on a worker's first run it is that proof's peak.

The raw results in `results/` were measured on an Apple M5 (10 cores, 16 GB) with Chrome 159, on 2026-12-18:
- `native-st*.jsonl` and `browser-chrome.jsonl`, `browser-chrome-rates.jsonl`: the single-threaded builds.
- `browser-chrome-mt.jsonl` and `native-mt.jsonl`: the threaded builds, with other apps closed. Every shape ran twice, the second time in reverse order (`pass`), so each has 10 samples.
- `browser-iphone.jsonl` and `browser-iphone-failures.jsonl`: an iPhone 17 Pro Max over HTTPS, 2026-12-19. `run` 1 was back to back on one page, `run` 2 reloaded the page after every proof. `browser-iphone-http.jsonl` is the same phone over plain http: correct proofs, but its times are not representative.
- `browser-iphone-reuse.jsonl`: the same phone over HTTPS with one reused worker, in Chrome (25 proofs) and Safari (the 6 that arrived before the server lost its connection). `browser-iphone-reuse-safari-screen.jsonl` has all 25 Safari times as shown on the phone, to 0.01 s.
- `native-st-digest.jsonl`: single-threaded proof digests, the reference for the threaded runs. Use its digests, not its times: other apps were running.
