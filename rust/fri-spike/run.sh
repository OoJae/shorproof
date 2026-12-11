#!/usr/bin/env bash
# Generates the spike's proofs into contracts/test/fixtures/fri-spike/ and a summary (one JSON
# object per line) into rust/fri-spike/results.jsonl. See docs/spikes/HASH_VERIFIER.md.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$here/../../contracts/test/fixtures/fri-spike"
mkdir -p "$out"
cargo build --release --manifest-path "$here/Cargo.toml" >/dev/null 2>&1
bin="$here/target/release/fri-spike"
: > "$here/results.jsonl"
run() {
  local name=$1
  shift
  (cd "$out" && "$bin" "$@" out="$name.hex") | sed "s/^{/{\"name\": \"$name\", /" | tee -a "$here/results.jsonl"
}
# name                  columns  rows          rate        arity     security
run tiny                w=4  log_n=10 log_rho=4 log_a=2 lambda=100 grind=16
# Plonkish/AIR-style: joinsplit-sized trace (2^14 rows), 32 or 8 committed columns.
run js14_w32_r6_a8      w=32 log_n=14 log_rho=6 log_a=3 lambda=100 grind=16
run js14_w32_r6_a16     w=32 log_n=14 log_rho=6 log_a=4 lambda=100 grind=16
run js14_w32_r6_a8_g24  w=32 log_n=14 log_rho=6 log_a=3 lambda=100 grind=24
run js14_w32_r7_a8_g24  w=32 log_n=14 log_rho=7 log_a=3 lambda=100 grind=24
run js14_w8_r6_a8       w=8  log_n=14 log_rho=6 log_a=3 lambda=100 grind=16
run js14_w32_r6_a8_128  w=32 log_n=14 log_rho=6 log_a=3 lambda=128 grind=24
# Multilinear/Spartan-style: one committed polynomial of 2^17 (an R1CS witness for joinsplit).
run ml17_w1_r6_a8       w=1  log_n=17 log_rho=6 log_a=3 lambda=100 grind=16
run ml17_w1_r6_a8_g24   w=1  log_n=17 log_rho=6 log_a=3 lambda=100 grind=24
run ml17_w1_r8_a8_g24   w=1  log_n=17 log_rho=8 log_a=3 lambda=100 grind=24
run ml17_w1_r6_a8_128   w=1  log_n=17 log_rho=6 log_a=3 lambda=128 grind=24
