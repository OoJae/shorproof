//! One WHIR commit + opening + verification over BN254's scalar field (`Field256`) with keccak Merkle
//! trees, timed phase by phase. The same code runs natively (`src/main.rs`) and in a browser (wasm-bindgen
//! export `bench`), so the two can be compared directly. Calls the reference implementation's public API
//! the way its own demo binary does; no WHIR code is copied here.

use whir::{
    algebra::{
        embedding::Identity,
        fields::Field256,
        linear_form::{Evaluate, LinearForm, MultilinearExtension},
    },
    buffer::Buffer,
    hash,
    transcript::{codecs::Empty, DomainSeparator, ProverState, VerifierState},
    DecodingRegime, Mode, Params, ProtocolConfig, RateSchedule,
};

type M = Identity<Field256>;

#[cfg(target_arch = "wasm32")]
mod clock {
    use wasm_bindgen::prelude::*;
    #[wasm_bindgen]
    extern "C" {
        // globalThis.performance.now(): available in windows, workers and Node.
        #[wasm_bindgen(js_namespace = performance, js_name = now)]
        fn perf_now() -> f64;
    }
    pub fn now_ms() -> f64 {
        perf_now()
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod clock {
    use std::{sync::OnceLock, time::Instant};
    static START: OnceLock<Instant> = OnceLock::new();
    pub fn now_ms() -> f64 {
        START.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
    }
}

pub use clock::now_ms;

/// Browser builds with threads: `initThreadPool(n)` starts n Web Workers for rayon (call it once, after init).
#[cfg(all(target_arch = "wasm32", feature = "parallel"))]
pub use wasm_bindgen_rayon::init_thread_pool;

/// Threads the prover can use: rayon's pool size in `parallel` builds, otherwise 1.
pub fn threads() -> usize {
    #[cfg(feature = "parallel")]
    return rayon::current_num_threads();
    #[cfg(not(feature = "parallel"))]
    return 1;
}

/// Result of one run, all times in milliseconds.
pub struct Run {
    pub num_variables: usize,
    pub bits: u32,
    pub pow: u32,
    pub rate: u32,
    pub fold: usize,
    pub seed: u64,
    pub threads: usize,
    pub setup_ms: f64,
    pub commit_ms: f64,
    pub open_ms: f64,
    pub verify_ms: f64,
    pub proof_bytes: usize,
    /// FNV-1a (64-bit) of the proof bytes, so builds can be checked to produce the same proof for a seed.
    pub proof_digest: u64,
}

impl Run {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"num_variables\":{},\"bits\":{},\"pow\":{},\"rate\":{},\"fold\":{},\"seed\":{},\"threads\":{},\"setup_ms\":{:.1},\"commit_ms\":{:.1},\"open_ms\":{:.1},\"prove_ms\":{:.1},\"verify_ms\":{:.2},\"proof_bytes\":{},\"proof_digest\":\"{:016x}\"}}",
            self.num_variables,
            self.bits,
            self.pow,
            self.rate,
            self.fold,
            self.seed,
            self.threads,
            self.setup_ms,
            self.commit_ms,
            self.open_ms,
            self.commit_ms + self.open_ms,
            self.verify_ms,
            self.proof_bytes,
            self.proof_digest
        )
    }
}

fn fnv1a(parts: &[&[u8]]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in parts.iter().flat_map(|p| p.iter()) {
        h = (h ^ u64::from(*b)).wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// Commit to a 2^num_variables vector, open it at one point, verify. Stepping rate schedule, Johnson
/// decoding, standard (non-ZK) mode: the same settings as the native reference runs in docs/spikes/WHIR.md.
/// Standard mode has no prover randomness, so the transcript (query positions, proof-of-work nonces) is fixed
/// by the input; `seed` changes the input so repeated runs sample different transcripts.
pub fn run(num_variables: usize, bits: u32, pow: u32, rate: u32, fold: usize, seed: u64) -> Run {
    let t0 = now_ms();
    let num_coeffs = 1usize << num_variables;
    let params = ProtocolConfig::<M>::derive(Params {
        mode: Mode::Standard,
        regime: DecodingRegime::Johnson,
        bits,
        pow,
        hash: hash::KECCAK,
        size: num_coeffs,
        rate,
        folds: [fold, fold],
        schedule: RateSchedule::Stepping,
    })
    .unwrap_or_else(|e| panic!("invalid parameters: {e:?}"));

    let ds = DomainSeparator::protocol(&params)
        .session(&"shorproof whir-wasm-bench")
        .instance(&Empty);
    let mut prover_state = ProverState::new_std(&ds);

    let embedding = M::default();
    // Full-width field elements (Montgomery form), deterministic.
    let vector: Vec<Field256> = (0..num_coeffs as u64)
        .map(|i| Field256::from((i ^ seed.rotate_left(32)).wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ seed))
        .collect();
    let linear_form = MultilinearExtension::new(vec![Field256::from(7u64); num_variables]);
    let evaluations = vec![linear_form.evaluate(&embedding, &vector)];
    let t1 = now_ms();

    let committed = params.commit(&mut prover_state, Buffer::from(vector.as_slice()));
    let t2 = now_ms();

    let forms: Vec<&dyn LinearForm<Field256>> = vec![&linear_form];
    let _ = params.prove(&mut prover_state, committed, &forms, &evaluations);
    let t3 = now_ms();

    let proof = prover_state.proof();
    let proof_bytes = proof.narg_string.len() + proof.hints.len();
    let proof_digest = fnv1a(&[&proof.narg_string[..], &proof.hints[..]]);

    let mut verifier_state = VerifierState::new_std(&ds, &proof);
    let commitment = params.receive_commitment(&mut verifier_state).expect("commitment");
    params
        .verify(&mut verifier_state, commitment, &forms, &evaluations)
        .expect("proof verifies");
    verifier_state.check_eof().expect("transcript fully read");
    let t4 = now_ms();

    Run {
        num_variables,
        bits,
        pow,
        rate,
        fold,
        seed,
        threads: threads(),
        setup_ms: t1 - t0,
        commit_ms: t2 - t1,
        open_ms: t3 - t2,
        verify_ms: t4 - t3,
        proof_bytes,
        proof_digest,
    }
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn bench(num_variables: usize, bits: u32, pow: u32, rate: u32, fold: usize, seed: u32) -> String {
    run(num_variables, bits, pow, rate, fold, u64::from(seed)).to_json()
}
