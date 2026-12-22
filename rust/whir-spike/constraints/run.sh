#!/usr/bin/env bash
# Checks the constraint system of docs/spikes/CONSTRAINTS.md on the four circuits. Writes the tables for
# contracts/test/WhirConstraintForms.t.sol, and the circuits and witnesses for ../prover to prover/circuits/.
# Works on a copy of circuits/ with two patches applied, which would change the verification keys of the pools on
# testnet: merkle.patch halves the Merkle hashing, and batch.patch sums the batch's totals after its loop over the
# orders, so that the 16 orders' constraints are the same and the verifier evaluates one for all of them.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$here/../../.."
NARGO="${NARGO:-$HOME/.nargo/bin/nargo}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
(cd "$root/circuits" && tar cf - --exclude target --exclude node_modules --exclude spikes .) | tar xf - -C "$tmp"
patch -s -p1 -d "$tmp" < "$here/merkle.patch"
patch -s -p1 -d "$tmp" < "$here/batch.patch"
cp "$here/joinsplit-merge.toml" "$tmp/joinsplit/Prover_merge.toml"
out="$root/contracts/test/fixtures/whir-constraints"
prover="$here/../prover/circuits"
mkdir -p "$out" "$prover"
cd "$tmp"
# The inputs as JSON, for the browser, which solves the circuits itself. Every value in these files is also JSON.
inputs() { # TOML file, name
  python3 - "$1" > "$prover/$2.inputs.json" <<'PY'
import json, re, sys
out = table = {}
for line in filter(None, (l.split("#")[0].strip() for l in open(sys.argv[1]))):
    if section := re.fullmatch(r"\[(\w+)\]", line):
        table = out[section[1]] = {}
    else:
        key, value = line.split("=", 1)
        table[key.strip()] = json.loads(value)
json.dump(out, sys.stdout)
PY
}
"$NARGO" test --workspace | grep "tests passed"
for c in joinsplit swap order batch; do
  "$NARGO" compile --package $c --print-acir > $c.acir 2> /dev/null
  "$NARGO" execute --package $c > /dev/null 2>&1
  cp target/$c.gz "$prover/"
  # Without the debug information, which holds this computer's paths.
  python3 -c 'import json, sys; d = json.load(sys.stdin); json.dump({k: d[k] for k in ("noir_version", "abi", "bytecode")}, sys.stdout)' \
    < target/$c.json > "$prover/$c.program.json"
  inputs $c/Prover.toml $c
done
"$NARGO" execute --package joinsplit --prover-name Prover_merge merge > /dev/null 2>&1
cp target/merge.gz "$prover/joinsplit_merge.gz"
inputs joinsplit/Prover_merge.toml joinsplit_merge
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
