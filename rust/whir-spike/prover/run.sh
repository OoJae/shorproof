#!/usr/bin/env bash
# Regenerates contracts/test/fixtures/whir-circuit/: complete proofs of the circuits, and proofs by dishonest
# provers. See docs/spikes/CONSTRAINTS.md. Needs ../constraints/run.sh first, which needs nargo.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$here/../../../contracts/test/fixtures/whir-circuit"
[ -f "$here/circuits/batch.json" ] || "$here/../constraints/run.sh"
mkdir -p "$out"
target="${CARGO_TARGET_DIR:-$here/target}"
cargo build --release --quiet --manifest-path "$here/Cargo.toml"
cd "$out"
run() { # output, circuit, witness, options
  local name=$1 circuit=$2 witness=$3
  shift 3
  "$target/release/whir-circuit-prover" "$here/circuits/$circuit.json" "$here/circuits/$witness.gz" "$name.json" seed=1 "$@"
}
# 128 bits, rate 1/64, 20-bit grinding cap.
for c in joinsplit swap order batch; do run $c $c $c; done
run joinsplit_merge joinsplit joinsplit_merge
# Parameters for the rejection tests, nowhere near secure.
run low joinsplit joinsplit bits=24 pow=6 rate=2
for lie in sbox digit product run wire:0 wire:89 pair:5 pair:40 bit:5 bit:63 one input:0 input:6 round:0 round:34 round:69 \
  value:0 value:1 value:2 value:3 value:4 value:5 twin; do
  run "lie_${lie/:/_}" joinsplit joinsplit bits=10 pow=2 rate=2 "lie=$lie"
done
# Batch's 16 orders share one copy of their constraints in the table: lies in slot 9's rows, and in its inputs.
for lie in slotrun:9 side:601 wire:41 digit input:20 input:3; do
  run "batch_lie_${lie/:/_}" batch batch bits=10 pow=2 rate=2 "lie=$lie"
done
