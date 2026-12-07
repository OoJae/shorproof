#!/usr/bin/env bash
# Build VK, a proof from Prover.toml, and the Solidity verifier for one circuit.
#
#   ./scripts/build-verifier.sh joinsplit
#
# Target is pinned to `evm` = keccak transcript + ZK. Never use `evm-no-zk`: the
# non-ZK variant leaks witness information, and our honest-claims statement
# (docs/CLAIMS.md) depends on the ZK variant.
set -euo pipefail

CIRCUIT="${1:?usage: build-verifier.sh <circuit>}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

BB="pnpm exec bb"
NARGO="${NARGO:-$HOME/.nargo/bin/nargo}"
TARGET=evm
OUT="target/$CIRCUIT"
SOL_OUT="$ROOT/../contracts/src/verifiers/generated"
mkdir -p "$OUT" "$SOL_OUT"

echo "== compile + execute ($CIRCUIT)"
"$NARGO" compile --package "$CIRCUIT" >/dev/null
"$NARGO" execute --package "$CIRCUIT" >/dev/null

echo "== gates"
$BB gates -b "target/$CIRCUIT.json" | tee "$OUT/gates.json"

echo "== write_vk (-t $TARGET)"
$BB write_vk -b "target/$CIRCUIT.json" -o "$OUT" -t "$TARGET"

echo "== prove (-t $TARGET)"
START=$(date +%s)
$BB prove -b "target/$CIRCUIT.json" -w "target/$CIRCUIT.gz" -k "$OUT/vk" -o "$OUT" -t "$TARGET"
echo "native prove: $(( $(date +%s) - START ))s"

echo "== verify"
$BB verify -p "$OUT/proof" -i "$OUT/public_inputs" -k "$OUT/vk" -t "$TARGET"

echo "== solidity verifier"
NAME="$(echo "${CIRCUIT:0:1}" | tr '[:lower:]' '[:upper:]')${CIRCUIT:1}Verifier"
$BB write_solidity_verifier -k "$OUT/vk" -o "$SOL_OUT/$NAME.sol" -t "$TARGET"
# Every generated file declares `contract HonkVerifier`; give each circuit a unique name.
sed -i.bak "s/^contract HonkVerifier is/contract $NAME is/" "$SOL_OUT/$NAME.sol" && rm -f "$SOL_OUT/$NAME.sol.bak"
grep -q "^contract $NAME is" "$SOL_OUT/$NAME.sol" || { echo "rename failed"; exit 1; }
grep -q "BaseZKHonkVerifier" "$SOL_OUT/$NAME.sol" || { echo "verifier is not the ZK variant — refusing"; exit 1; }
# File name only, so the checksum file carries no machine path (check with: cd "$SOL_OUT" && shasum -a 256 -c "$NAME.sol.sha256").
(cd "$SOL_OUT" && shasum -a 256 "$NAME.sol") | tee "$SOL_OUT/$NAME.sol.sha256"
cp "$OUT/proof" "$OUT/public_inputs" "$ROOT/../contracts/test/fixtures/$CIRCUIT/" 2>/dev/null || {
  mkdir -p "$ROOT/../contracts/test/fixtures/$CIRCUIT" && cp "$OUT/proof" "$OUT/public_inputs" "$ROOT/../contracts/test/fixtures/$CIRCUIT/"; }

ls -la "$OUT"
