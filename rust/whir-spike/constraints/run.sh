#!/usr/bin/env bash
# Checks the constraint system of docs/spikes/CONSTRAINTS.md on the four circuits. Writes the tables for
# contracts/test/WhirConstraintForms.t.sol, and the circuits and witnesses for ../prover to prover/circuits/.
# Works on a copy of circuits/ with merkle.patch applied: the patch halves the Merkle hashing, but it would change
# the verification keys of the pools on testnet.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$here/../../.."
NARGO="${NARGO:-$HOME/.nargo/bin/nargo}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
(cd "$root/circuits" && tar cf - --exclude target --exclude node_modules --exclude spikes .) | tar xf - -C "$tmp"
patch -s -p1 -d "$tmp" < "$here/merkle.patch"
cp "$here/joinsplit-merge.toml" "$tmp/joinsplit/Prover_merge.toml"
out="$root/contracts/test/fixtures/whir-constraints"
prover="$here/../prover/circuits"
mkdir -p "$out" "$prover"
cd "$tmp"
"$NARGO" test --workspace | grep "tests passed"
for c in joinsplit swap order batch; do
  "$NARGO" compile --package $c --print-acir > $c.acir 2> /dev/null
  "$NARGO" execute --package $c > /dev/null 2>&1
  cp target/$c.gz "$prover/"
done
"$NARGO" execute --package joinsplit --prover-name Prover_merge merge > /dev/null 2>&1
cp target/merge.gz "$prover/joinsplit_merge.gz"
model() { # circuit, witness, log2 of the vector, table, circuit file
  python3 "$here/model.py" "$root/packages/sdk/src/crypto/poseidon2-bn254-t4.json" "$1.acir" "target/$2.gz" "$3" "$4" "$5" \
    > "$2.log" 2>&1
}
pids=()
for c in joinsplit:14 swap:14 order:14 batch:15; do
  model "${c%:*}" "${c%:*}" "${c#*:}" "$out/${c%:*}.json" "$prover/${c%:*}.json" & pids+=($!)
done
model joinsplit merge 14 merge-table.json merge.json & pids+=($!)
for p in "${pids[@]}"; do wait "$p" || { cat ./*.log; exit 1; }; done
cat joinsplit.log merge.log swap.log order.log batch.log
# The table and the steps describe the circuit, not one transfer.
cmp merge.json "$prover/joinsplit.json" && echo "another witness gives the same circuit"
