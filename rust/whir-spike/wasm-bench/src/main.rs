//! Native run of the same benchmark: `native <num_variables> <bits> <pow> <rate> <fold> [reps] [first_seed]`.
//! Prints one JSON line per repetition; repetition i uses seed first_seed + i.

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let arg = |i: usize, d: &str| a.get(i).cloned().unwrap_or_else(|| d.to_string());
    let n: usize = arg(0, "17").parse().unwrap();
    let bits: u32 = arg(1, "128").parse().unwrap();
    let pow: u32 = arg(2, "24").parse().unwrap();
    let rate: u32 = arg(3, "6").parse().unwrap();
    let fold: usize = arg(4, "3").parse().unwrap();
    let reps: u64 = arg(5, "1").parse().unwrap();
    let first: u64 = arg(6, "1").parse().unwrap();
    for seed in first..first + reps {
        println!("{}", whir_wasm_bench::run(n, bits, pow, rate, fold, seed).to_json());
    }
}
