#!/usr/bin/env bash
# Bundle the spike. bb.js spawns workers via new URL('./main.worker.js', import.meta.url),
# so both workers are built as separate entries next to main.js.
set -euo pipefail
cd "$(dirname "$0")"
REPO="$(cd ../../.. && pwd)"
ESBUILD="$(ls -d "$REPO"/node_modules/.pnpm/esbuild@*/node_modules/esbuild/bin/esbuild | head -1)"
BB="$(cd ../../node_modules/@aztec/bb.js && pwd -P)/dest/browser/barretenberg_wasm"
"$ESBUILD" main.ts \
  "$BB/barretenberg_wasm_main/factory/browser/main.worker.js" \
  "$BB/barretenberg_wasm_thread/factory/browser/thread.worker.js" \
  --bundle --format=esm --platform=browser --target=es2022 --outdir=dist --entry-names='[name]' \
  --log-level=warning
ls -la dist
