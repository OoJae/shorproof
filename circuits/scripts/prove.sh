#!/usr/bin/env bash
# An extra proof for a circuit whose VK build-verifier.sh already wrote (same circuit, same VK),
# from another Prover file, copied into contracts/test/fixtures/<fixture>/.
#
#   ./scripts/prove.sh swap Prover-agent swap-agent
#
# Target pinned to `evm` (keccak transcript + ZK), as in build-verifier.sh.
set -euo pipefail

CIRCUIT="${1:?usage: prove.sh <circuit> <prover-name> <fixture-dir>}"
PROVER="${2:?usage: prove.sh <circuit> <prover-name> <fixture-dir>}"
FIXTURE="${3:?usage: prove.sh <circuit> <prover-name> <fixture-dir>}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

BB="pnpm exec bb"
NARGO="${NARGO:-$HOME/.nargo/bin/nargo}"
TARGET=evm
VK="target/$CIRCUIT/vk"
OUT="target/$FIXTURE"
[ -f "$VK" ] || { echo "no $VK: run build-verifier.sh $CIRCUIT first"; exit 1; }
mkdir -p "$OUT" "$ROOT/../contracts/test/fixtures/$FIXTURE"

echo "== execute ($CIRCUIT, $PROVER.toml)"
"$NARGO" execute --package "$CIRCUIT" --prover-name "$PROVER" "$FIXTURE" >/dev/null

echo "== prove (-t $TARGET)"
$BB prove -b "target/$CIRCUIT.json" -w "target/$FIXTURE.gz" -k "$VK" -o "$OUT" -t "$TARGET"

echo "== verify"
$BB verify -p "$OUT/proof" -i "$OUT/public_inputs" -k "$VK" -t "$TARGET"

cp "$OUT/proof" "$OUT/public_inputs" "$ROOT/../contracts/test/fixtures/$FIXTURE/"
ls -la "$OUT"
