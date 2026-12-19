#!/usr/bin/env bash
# Builds the browser version of the prover: pkg/ (one thread), pkg-mt/ (threads), noir/ (solves the circuits) and
# circuits/. Needs ../../constraints/run.sh first, `pnpm install` at the root of the repository, and the toolchains
# in ../../wasm-bench/README.md.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$here/../../../.."
target="${CARGO_TARGET_DIR:-$here/../target}"
STABLE="${STABLE:-1.96.0}" NIGHTLY="${NIGHTLY:-nightly-2026-12-18}"
[ -f "$here/../circuits/joinsplit.program.json" ] || "$here/../../constraints/run.sh"
rm -rf "$here/pkg" "$here/pkg-mt" "$here/noir" "$here/circuits"
mkdir -p "$here/noir" "$here/circuits"
cp "$here"/../circuits/* "$here/circuits/"

build() { # toolchain, output, cargo arguments
  local toolchain=$1 out=$2
  shift 2
  CARGO_TARGET_DIR="$target/$out" cargo "+$toolchain" build --release --quiet --lib --target wasm32-unknown-unknown \
    --manifest-path "$here/../Cargo.toml" --no-default-features \
    --config 'profile.release.lto="fat"' --config profile.release.codegen-units=1 "$@"
  wasm-bindgen --target web --out-dir "$here/$out" \
    "$target/$out/wasm32-unknown-unknown/release/whir_circuit_prover.wasm"
}
# Panic messages hold source paths: leave this computer's home folder out of them.
paths="--remap-path-prefix=$HOME=~"
RUSTFLAGS="$paths" build "$STABLE" pkg & st=$!
# Why these linker flags are needed: ../../wasm-bench/README.md. The shared memory may grow to 1 GB: phones may refuse a
# larger maximum, and batch, the largest circuit, uses 484 MB.
shared='-C target-feature=+atomics,+bulk-memory -C link-arg=--shared-memory -C link-arg=--import-memory'
shared+=' -C link-arg=--max-memory=1073741824 -C link-arg=--export=__heap_base'
for s in init_tls tls_size tls_align tls_base; do shared+=" -C link-arg=--export=__${s/init_tls/wasm_init_tls}"; done
RUSTFLAGS="$shared $paths" build "$NIGHTLY" pkg-mt --features parallel -Z build-std=panic_abort,std & mt=$!
wait $st && wait $mt
grep -q 'shared:true' "$here/pkg-mt/whir_circuit_prover.js" || { echo "the threaded build's memory isn't shared"; exit 1; }

# noir_js, from the lockfile's version, with its WebAssembly beside it.
modules="$root/apps/web/node_modules/@noir-lang"
esbuild="$(ls -d "$root"/node_modules/.pnpm/esbuild@*/node_modules/esbuild/bin/esbuild | head -1)"
(cd "$root/apps/web" && "$esbuild" --bundle --format=esm --platform=browser --target=es2022 --log-level=warning \
  --outfile="$here/noir/noir.js" <<'JS'
import { Noir } from "@noir-lang/noir_js";
import initACVM from "@noir-lang/acvm_js";
import initABI from "@noir-lang/noirc_abi";
export async function solver(program, acvm, abi) {
  await Promise.all([initACVM({ module_or_path: acvm }), initABI({ module_or_path: abi })]);
  const noir = new Noir(program);
  return async (inputs) => (await noir.execute(inputs)).witness;
}
JS
)
cp "$modules/acvm_js/web/acvm_js_bg.wasm" "$modules/noirc_abi/web/noirc_abi_wasm_bg.wasm" "$here/noir/"
wc -c "$here"/pkg*/*.wasm "$here"/noir/*
