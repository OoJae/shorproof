#!/usr/bin/env bash
# Checks the constraint system of docs/spikes/CONSTRAINTS.md on the four circuits and writes the tables for
# contracts/test/WhirConstraintForms.t.sol. Works on a copy of circuits/ with merkle.patch applied: the patch
# halves the Merkle hashing, but it would change the verification keys of the pools on testnet.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$here/../../.."
NARGO="${NARGO:-$HOME/.nargo/bin/nargo}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
(cd "$root/circuits" && tar cf - --exclude target --exclude node_modules --exclude spikes .) | tar xf - -C "$tmp"
patch -s -p1 -d "$tmp" < "$here/merkle.patch"
out="$root/contracts/test/fixtures/whir-constraints"
mkdir -p "$out"
cd "$tmp"
"$NARGO" test --workspace | grep "tests passed"
for c in joinsplit swap order batch; do
  "$NARGO" compile --package $c --print-acir > $c.acir 2> /dev/null
  "$NARGO" execute --package $c > /dev/null 2>&1
done
pids=()
for c in joinsplit:14 swap:14 order:14 batch:15; do
  python3 "$here/model.py" "$root/packages/sdk/src/crypto/poseidon2-bn254-t4.json" \
    "${c%:*}.acir" "target/${c%:*}.gz" "${c#*:}" "$out/${c%:*}.json" > "${c%:*}.log" 2>&1 &
  pids+=($!)
done
for p in "${pids[@]}"; do wait "$p" || { cat ./*.log; exit 1; }; done
cat joinsplit.log swap.log order.log batch.log
