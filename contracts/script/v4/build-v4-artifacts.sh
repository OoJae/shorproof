#!/usr/bin/env bash
# Rebuild test/fixtures/v4/*.json from Uniswap v4-core at the pinned commit and check them
# against test/fixtures/v4/SHA256SUMS. Only these three sources are compiled; v4-core's own tests
# (whose config enables ffi) are never run.
#
#   contracts/script/v4/build-v4-artifacts.sh
#
# The PoolManager built this way is byte-identical to Uniswap's Ethereum mainnet PoolManager
# (0x000000000004444c5dc75cB358380D2e3dE08A90) apart from its immutable self-address (checked
# 2026-12-07). v4-core is BUSL-1.1 (test/fixtures/v4/BUSL_LICENSE): we deploy it only on testnet.
set -euo pipefail
COMMIT=e50237c43811bd9b526eff40f26772152a42daba # tag v4.0.0
DST="$(cd "$(dirname "$0")/../../test/fixtures/v4" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
git clone -q --depth 1 --branch v4.0.0 https://github.com/Uniswap/v4-core.git "$WORK/v4-core"
cd "$WORK/v4-core"
[ "$(git rev-parse HEAD)" = "$COMMIT" ] || { echo "tag v4.0.0 no longer points at $COMMIT"; exit 1; }
git submodule update --init --depth 1 lib/solmate
forge build src/PoolManager.sol src/test/PoolModifyLiquidityTest.sol src/test/PoolSwapTest.sol >/dev/null
for c in PoolManager PoolModifyLiquidityTest PoolSwapTest; do
  python3 - "out/$c.sol/$c.json" "$WORK/$c.json" "$COMMIT" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
json.dump({"abi": d["abi"], "bytecode": {"object": d["bytecode"]["object"]},
           "deployedBytecode": {"object": d["deployedBytecode"]["object"]},
           "source": f"github.com/Uniswap/v4-core@{sys.argv[3]} (tag v4.0.0)",
           "compiler": "solc 0.8.26, via_ir, optimizer_runs 44444444, evm cancun, bytecode_hash none"},
          open(sys.argv[2], "w"))
PY
done
cd "$WORK" && shasum -a 256 -c "$DST/SHA256SUMS"
