#!/usr/bin/env bash
# Regenerates contracts/test/fixtures/whir-spike/ with the reference prover. See docs/spikes/WHIR.md.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$here/../../../contracts/test/fixtures/whir-spike"
mkdir -p "$out"
target="${CARGO_TARGET_DIR:-$here/target}"
cargo build --release --quiet --manifest-path "$here/Cargo.toml"
run() {
  local name=$1
  shift
  (cd "$out" && "$target/release/whir-sol-fixtures" "$name.json" "$@")
}
# Small shapes for the rejection tests (nowhere near secure).
run tiny         n=9 bits=24 pow=6 rate=2 fold=3 seed=1
run tiny_bad_value n=9 bits=24 pow=6 rate=2 fold=3 seed=1 cheat=value
run fold1        n=6 bits=24 pow=6 rate=2 fold=1 seed=1
run fold2        n=9 bits=24 pow=6 rate=2 fold=2 seed=1
run flat         n=5 bits=24 pow=6 rate=3 fold=6 seed=1
run flat_bad_vector n=5 bits=24 pow=6 rate=3 fold=6 seed=1 cheat=final
run flat_zero     n=5 bits=24 pow=6 rate=3 fold=6 seed=1 cheat=zero
# An unusual target that makes every sumcheck step grind as well.
run ground       n=6 bits=225 pow=14 rate=6 fold=3 seed=1
# The recommended shape: 2^17 values, 128 bits, rate 1/32, 20-bit grinding cap.
for seed in 1 2 3; do
  run "v17_b128_r5_p20_s$seed" n=17 bits=128 pow=20 rate=5 fold=3 seed=$seed
done
# Comparison shapes measured in docs/spikes/WHIR.md.
run v17_b128_r6_p24 n=17 bits=128 pow=24 rate=6 fold=3 seed=1
run v17_b128_r4_p20 n=17 bits=128 pow=20 rate=4 fold=3 seed=1
run v17_b100_r6_p20 n=17 bits=100 pow=20 rate=6 fold=3 seed=1
# The shapes of docs/spikes/CONSTRAINTS.md: a 2^14 (batch: 2^15) witness and its random twin, side by side.
for rate in 5 6; do
  run "twin14_b128_r${rate}_p20" n=15 bits=128 pow=20 rate=$rate fold=3 first=4 seed=1
done
run twin15_b128_r6_p20 n=16 bits=128 pow=20 rate=6 fold=3 first=4 seed=1
