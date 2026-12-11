//! Spike prover for docs/spikes/HASH_VERIFIER.md.
//!
//! It proves a DEEP-FRI batch opening: `w` random polynomials of degree < N (standing in for a
//! circuit's committed columns) are evaluated on a domain of size D = N / rate, committed in one
//! keccak Merkle tree (one leaf per row), opened at an out-of-domain point z and at z·ω_N, and
//! their DEEP quotient is shown to be low-degree with FRI (arity a, keccak trees, proof-of-work
//! grinding, final polynomial sent in the clear). Field: BN254's scalar field, the field our Noir
//! circuits already use, so Poseidon2 stays native.
//!
//! This is the part of a hash-based SNARK that dominates proof size and verifier cost. It is not a
//! full SNARK: there is no constraint system behind the columns (see the doc for what that adds).
//!
//! Usage: fri-spike log_n=14 log_rho=6 w=32 log_a=3 lambda=100 grind=16 seed=1 out=proof.hex
//! Prints a JSON summary; writes the proof as one hex line (0x-prefixed).

use ark_bn254::Fr;
use ark_ff::{batch_inversion, BigInteger, Field, One, PrimeField, UniformRand, Zero};
use ark_poly::{EvaluationDomain, Radix2EvaluationDomain};
use ark_std::rand::{rngs::StdRng, SeedableRng};
use rayon::prelude::*;
use std::collections::BTreeMap;
use std::time::Instant;
use tiny_keccak::{Hasher, Keccak};

type H = [u8; 32];

fn keccak(parts: &[&[u8]]) -> H {
    let mut k = Keccak::v256();
    for p in parts {
        k.update(p);
    }
    let mut o = [0u8; 32];
    k.finalize(&mut o);
    o
}

fn fe(x: &Fr) -> H {
    let b = x.into_bigint().to_bytes_be();
    let mut o = [0u8; 32];
    o[32 - b.len()..].copy_from_slice(&b);
    o
}

fn word(v: u64) -> H {
    let mut o = [0u8; 32];
    o[24..].copy_from_slice(&v.to_be_bytes());
    o
}

fn leading_zero_bits(h: &H) -> u32 {
    let mut n = 0;
    for b in h {
        if *b == 0 {
            n += 8;
        } else {
            return n + b.leading_zeros();
        }
    }
    n
}

/// keccak transcript: absorb(x) sets s = keccak(s ‖ x); a challenge sets s = keccak(s) and reads
/// s as a big-endian integer mod p (the same rule as the Solidity verifier).
struct Transcript {
    s: H,
}

impl Transcript {
    fn absorb(&mut self, data: &[u8]) {
        self.s = keccak(&[&self.s, data]);
    }
    fn squeeze(&mut self) -> Fr {
        self.s = keccak(&[&self.s]);
        Fr::from_be_bytes_mod_order(&self.s)
    }
}

struct Tree {
    levels: Vec<Vec<H>>,
}

impl Tree {
    fn new(leaves: Vec<H>) -> Self {
        assert!(leaves.len().is_power_of_two());
        let mut levels = vec![leaves];
        while levels.last().unwrap().len() > 1 {
            let next: Vec<H> = levels.last().unwrap().par_chunks(2).map(|c| keccak(&[&c[0], &c[1]])).collect();
            levels.push(next);
        }
        Tree { levels }
    }
    fn root(&self) -> H {
        self.levels.last().unwrap()[0]
    }
    /// Siblings needed to rebuild the root from the leaves at `idx` (sorted, unique), level by level,
    /// left to right: a sibling is sent only when it can't be computed from the opened set.
    fn multiproof(&self, idx: &[usize]) -> Vec<H> {
        let mut cur = idx.to_vec();
        let mut out = vec![];
        for level in 0..self.levels.len() - 1 {
            let mut next = vec![];
            let mut i = 0;
            while i < cur.len() {
                let x = cur[i];
                if x % 2 == 0 && i + 1 < cur.len() && cur[i + 1] == x + 1 {
                    i += 2;
                } else {
                    out.push(self.levels[level][x ^ 1]);
                    i += 1;
                }
                next.push(x >> 1);
            }
            cur = next;
        }
        out
    }
}

/// Fold one coset of `a` values (points x0·μ^k) to the value at x0^a, as log2(a) binary folds:
/// f'(x²) = (f(x)+f(-x))/2 + β·(f(x)-f(-x))/(2x), with β squared after each level.
fn fold_coset(vals: &mut [Fr], x0inv: Fr, beta: Fr, mu_inv: &[Fr], inv2: Fr) -> Fr {
    let mut m = vals.len();
    let mut base_inv = x0inv;
    let mut b = beta;
    let mut step = 1;
    while m > 1 {
        let h = m / 2;
        for k in 0..h {
            let xinv = base_inv * mu_inv[k * step];
            let (e, o) = (vals[k], vals[k + h]);
            vals[k] = inv2 * ((e + o) + b * xinv * (e - o));
        }
        base_inv.square_in_place();
        b.square_in_place();
        step *= 2;
        m = h;
    }
    vals[0]
}

fn arg(args: &BTreeMap<String, String>, k: &str, default: &str) -> String {
    args.get(k).cloned().unwrap_or_else(|| default.to_string())
}

fn main() {
    let args: BTreeMap<String, String> = std::env::args()
        .skip(1)
        .filter_map(|a| a.split_once('=').map(|(k, v)| (k.to_string(), v.to_string())))
        .collect();
    if args.contains_key("constants") {
        use ark_ff::FftField;
        println!("ROOT28 = {}", Fr::TWO_ADIC_ROOT_OF_UNITY.into_bigint());
        println!("GENERATOR = {}", Fr::GENERATOR.into_bigint());
        return;
    }
    let log_n: usize = arg(&args, "log_n", "14").parse().unwrap();
    let log_rho: usize = arg(&args, "log_rho", "6").parse().unwrap();
    let w: usize = arg(&args, "w", "32").parse().unwrap();
    let log_a: usize = arg(&args, "log_a", "3").parse().unwrap();
    let lambda: f64 = arg(&args, "lambda", "100").parse().unwrap();
    let grind: u32 = arg(&args, "grind", "16").parse().unwrap();
    let seed: u64 = arg(&args, "seed", "1").parse().unwrap();
    let out_path = arg(&args, "out", "proof.hex");

    let n = 1usize << log_n;
    let log_d = log_n + log_rho;
    assert!(log_d <= 28, "BN254's scalar field has 2-adicity 28");
    let d = 1usize << log_d;
    let a = 1usize << log_a;
    let l = log_n / log_a;
    assert!(l >= 1);
    let final_len = n >> (log_a * l);
    // Johnson-bound (proven) FRI query soundness: per-query error sqrt(rate)·(1 + 1/(2m)), m = 16.
    // BN254's 254-bit field makes the commit-phase and DEEP terms negligible.
    let bits_per_query = log_rho as f64 / 2.0 - (1.0 + 1.0 / 32.0f64).log2();
    let q = ((lambda - grind as f64) / bits_per_query).ceil() as usize;

    let packed: u128 = (log_n as u128)
        | (log_rho as u128) << 8
        | (w as u128) << 16
        | (log_a as u128) << 32
        | (l as u128) << 40
        | (q as u128) << 48
        | (grind as u128) << 64
        | (final_len as u128) << 72;
    let mut word0 = [0u8; 32];
    word0[16..].copy_from_slice(&packed.to_be_bytes());

    let t0 = Instant::now();
    let mut rng = StdRng::seed_from_u64(seed);
    let dom_d = Radix2EvaluationDomain::<Fr>::new(d).unwrap();
    let omega_d = dom_d.group_gen();
    let omega_n = omega_d.pow([1u64 << log_rho]);
    let coeffs: Vec<Vec<Fr>> = (0..w).map(|_| (0..n).map(|_| Fr::rand(&mut rng)).collect()).collect();
    let evals: Vec<Vec<Fr>> = coeffs.par_iter().map(|c| dom_d.fft(c)).collect();

    let rows: Vec<H> = (0..d)
        .into_par_iter()
        .map(|i| {
            let mut k = Keccak::v256();
            for col in evals.iter() {
                k.update(&fe(&col[i]));
            }
            let mut o = [0u8; 32];
            k.finalize(&mut o);
            o
        })
        .collect();
    let ttree = Tree::new(rows);

    let mut tr = Transcript { s: keccak(&[&word0]) };
    tr.absorb(&ttree.root());
    let z = tr.squeeze();
    assert!(z.pow([d as u64]) != Fr::one(), "z landed in the domain");
    let zw = z * omega_n;
    let horner = |c: &Vec<Fr>, x: Fr| c.iter().rev().fold(Fr::zero(), |acc, co| acc * x + co);
    let fz: Vec<Fr> = coeffs.par_iter().map(|c| horner(c, z)).collect();
    let fzw: Vec<Fr> = coeffs.par_iter().map(|c| horner(c, zw)).collect();
    let mut ood = vec![];
    for v in fz.iter().chain(fzw.iter()) {
        ood.extend_from_slice(&fe(v));
    }
    tr.absorb(&ood);
    let alpha = tr.squeeze();

    // DEEP quotient g(x) = Σ α^c (f_c(x) - f_c(z))/(x - z) + α^w Σ α^c (f_c(x) - f_c(zω))/(x - zω).
    let xs: Vec<Fr> = dom_d.elements().collect();
    let mut inv_z: Vec<Fr> = xs.par_iter().map(|x| *x - z).collect();
    batch_inversion(&mut inv_z);
    let mut inv_zw: Vec<Fr> = xs.par_iter().map(|x| *x - zw).collect();
    batch_inversion(&mut inv_zw);
    let alpha_w = alpha.pow([w as u64]);
    let g: Vec<Fr> = (0..d)
        .into_par_iter()
        .map(|i| {
            let (mut acc_a, mut acc_b) = (Fr::zero(), Fr::zero());
            for c in (0..w).rev() {
                acc_a = acc_a * alpha + (evals[c][i] - fz[c]);
                acc_b = acc_b * alpha + (evals[c][i] - fzw[c]);
            }
            acc_a * inv_z[i] + alpha_w * acc_b * inv_zw[i]
        })
        .collect();
    drop(evals);

    // FRI: commit layer ℓ in cosets of `a` (leaf j = values at j + k·half), fold with β_ℓ.
    let mu = omega_d.pow([(d / a) as u64]);
    let mu_inv_base = mu.inverse().unwrap();
    let mu_inv: Vec<Fr> = (0..a / 2).map(|k| mu_inv_base.pow([k as u64])).collect();
    let inv2 = Fr::from(2u64).inverse().unwrap();
    let mut cur = g;
    let mut omega_l = omega_d;
    let mut layers: Vec<(Tree, Vec<Fr>)> = vec![];
    for _ in 0..l {
        let half = cur.len() / a;
        let leaves: Vec<H> = (0..half)
            .into_par_iter()
            .map(|j| {
                let mut k = Keccak::v256();
                for t in 0..a {
                    k.update(&fe(&cur[j + t * half]));
                }
                let mut o = [0u8; 32];
                k.finalize(&mut o);
                o
            })
            .collect();
        let tree = Tree::new(leaves);
        tr.absorb(&tree.root());
        let beta = tr.squeeze();
        let omega_l_inv = omega_l.inverse().unwrap();
        let next: Vec<Fr> = (0..half)
            .into_par_iter()
            .map(|j| {
                let mut vals: Vec<Fr> = (0..a).map(|t| cur[j + t * half]).collect();
                fold_coset(&mut vals, omega_l_inv.pow([j as u64]), beta, &mu_inv, inv2)
            })
            .collect();
        layers.push((tree, cur));
        cur = next;
        omega_l = omega_l.pow([a as u64]);
    }
    let dom_f = Radix2EvaluationDomain::<Fr>::new(cur.len()).unwrap();
    assert_eq!(dom_f.group_gen(), omega_l);
    let final_coeffs = dom_f.ifft(&cur);
    assert!(final_coeffs[final_len..].iter().all(|c| c.is_zero()), "final layer is not low-degree");
    let mut fin = vec![];
    for c in &final_coeffs[..final_len] {
        fin.extend_from_slice(&fe(c));
    }
    tr.absorb(&fin);

    let tg = Instant::now();
    let mut nonce = 0u64;
    while leading_zero_bits(&keccak(&[&tr.s, &word(nonce)])) < grind {
        nonce += 1;
    }
    let grind_ms = tg.elapsed().as_millis();
    tr.absorb(&word(nonce));

    let mut idx: Vec<usize> = (0..q as u64)
        .map(|t| {
            let h = keccak(&[&tr.s, &word(t)]);
            (u64::from_be_bytes(h[24..].try_into().unwrap()) as usize) & (d - 1)
        })
        .collect();
    idx.sort_unstable();
    idx.dedup();

    // Serialise.
    let mut out: Vec<u8> = vec![];
    let mut sections: Vec<(String, usize)> = vec![];
    let mut mark = |name: &str, out: &Vec<u8>, start: usize| sections.push((name.to_string(), out.len() - start));
    let s = out.len();
    out.extend_from_slice(&word0);
    out.extend_from_slice(&ttree.root());
    out.extend_from_slice(&ood);
    for (t, _) in &layers {
        out.extend_from_slice(&t.root());
    }
    out.extend_from_slice(&fin);
    out.extend_from_slice(&word(nonce));
    mark("header, roots, ood values, final poly, nonce", &out, s);

    // Rows again for the opened indices (recomputed from coefficients would be slow; re-evaluate).
    let s = out.len();
    let opened_rows: Vec<Vec<Fr>> = {
        let ev: Vec<Vec<Fr>> = coeffs.par_iter().map(|c| dom_d.fft(c)).collect();
        idx.iter().map(|&i| ev.iter().map(|col| col[i]).collect()).collect()
    };
    for r in &opened_rows {
        for v in r {
            out.extend_from_slice(&fe(v));
        }
    }
    mark("trace rows", &out, s);
    let s = out.len();
    for h in ttree.multiproof(&idx) {
        out.extend_from_slice(&h);
    }
    mark("trace merkle", &out, s);

    let mut pos = idx.clone();
    for (li, (tree, vals)) in layers.iter().enumerate() {
        let half = vals.len() / a;
        let mut leaves: Vec<usize> = pos.iter().map(|p| p % half).collect();
        leaves.sort_unstable();
        leaves.dedup();
        let s = out.len();
        for &j in &leaves {
            for t in 0..a {
                out.extend_from_slice(&fe(&vals[j + t * half]));
            }
        }
        mark(&format!("layer {li} cosets"), &out, s);
        let s = out.len();
        for h in tree.multiproof(&leaves) {
            out.extend_from_slice(&h);
        }
        mark(&format!("layer {li} merkle"), &out, s);
        pos = leaves;
    }
    let prove_ms = t0.elapsed().as_millis();

    std::fs::write(&out_path, format!("0x{}\n", hex(&out))).unwrap();
    let nonzero = out.iter().filter(|b| **b != 0).count();
    let secs: Vec<String> = sections.iter().map(|(k, v)| format!("\"{k}\": {v}")).collect();
    println!(
        "{{\"log_n\": {log_n}, \"log_rho\": {log_rho}, \"w\": {w}, \"a\": {a}, \"layers\": {l}, \"final_len\": {final_len}, \"lambda\": {lambda}, \"grind\": {grind}, \"queries\": {q}, \"unique_queries\": {}, \"bytes\": {}, \"nonzero_bytes\": {nonzero}, \"prove_ms\": {prove_ms}, \"grind_ms\": {grind_ms}, \"sections\": {{{}}}, \"out\": \"{out_path}\"}}",
        idx.len(),
        out.len(),
        secs.join(", ")
    );
}

fn hex(b: &[u8]) -> String {
    const D: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(b.len() * 2);
    for x in b {
        s.push(D[(x >> 4) as usize] as char);
        s.push(D[(x & 15) as usize] as char);
    }
    s
}
