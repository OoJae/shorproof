//! What the Solidity WHIR verifiers need to know about the reference's parameters, and how fixtures are written.
//! Shared by this exporter and by `../prover`.

use std::{
    borrow::Cow,
    fmt::Write as _,
    sync::{Arc, LazyLock},
};

use ark_ff::{BigInteger, Field, PrimeField};
use sha3::{Digest, Keccak256};
use spongefish::instantiations::Hash as DigestSponge;
use whir::{
    algebra::{
        embedding::Identity,
        fields::{Field256, FieldWithSize},
    },
    bits::Bits,
    engines::{Engine, EngineId},
    hash::{Hash, HashEngine, ENGINES},
    protocols::{
        irs_commit::{Config as IrsConfig, IrsMode, IrsParams},
        proof_of_work::Config as PowConfig,
        sumcheck::{Config as SumcheckConfig, SumcheckMode},
    },
    Params, ProtocolConfig,
};

pub type M = Identity<Field256>;
pub type F = Field256;
/// The transcript: spongefish's bridge over Ethereum's keccak256.
pub type Sponge = DigestSponge<Keccak256>;

/// The hash of the Merkle trees and the grinding: keccak256 in the EVM's byte order.
///
/// The reference writes a field element as 32 little-endian bytes, and the EVM reads a word big-endian, so a verifier
/// on chain would have to reverse every element it opens, at about 130 gas each. This engine reverses every 32-byte
/// word of its input before hashing, and the digest after. Holding each digest reversed, the verifier then sees
/// leaf = keccak256(the row's elements as big-endian words) and node = keccak256(left | right), with no reversing.
/// `evm_hints` reverses the hints' words to match. Everything it hashes is a whole number of words.
pub struct EvmKeccak;

impl HashEngine for EvmKeccak {
    fn name(&self) -> Cow<'_, str> {
        "shorproof/keccak256-evm-words".into()
    }

    fn supports_size(&self, size: usize) -> bool {
        size % 32 == 0
    }

    fn hash_many(&self, size: usize, input: &[u8], output: &mut [Hash]) {
        assert!(size % 32 == 0 && input.len() == size * output.len(), "whole words only");
        let mut words = vec![0u8; size];
        for (i, out) in output.iter_mut().enumerate() {
            words.copy_from_slice(&input[i * size..(i + 1) * size]);
            words.chunks_exact_mut(32).for_each(<[u8]>::reverse);
            out.0 = Keccak256::digest(&words).into();
            out.0.reverse();
        }
    }
}

/// Registers EvmKeccak with the reference, once, and returns its id for `Params::hash`.
pub fn evm_keccak() -> EngineId {
    static ID: LazyLock<EngineId> = LazyLock::new(|| {
        let engine = Arc::new(EvmKeccak);
        let id = engine.engine_id();
        ENGINES.register(engine);
        id
    });
    *ID
}

/// The hints as the Solidity verifiers read them. They are only opened rows and Merkle siblings, 32 bytes each, so
/// reversing every word makes the rows big-endian and the siblings EvmKeccak's digests as the verifier holds them.
pub fn evm_hints(hints: &[u8]) -> Vec<u8> {
    assert_eq!(hints.len() % 32, 0, "hints are whole words");
    let mut out = hints.to_vec();
    out.chunks_exact_mut(32).for_each(<[u8]>::reverse);
    out
}

/// What the Solidity verifier needs to know about one committed code and the step that opens it.
pub struct Code {
    pub irs: IrsConfig<M>,
    pub ood: usize,
    pub sumcheck_pow: PowConfig,
    pub query_pow: PowConfig,
}

impl Code {
    fn log(x: usize) -> u32 {
        assert!(x.is_power_of_two());
        x.ilog2()
    }

    pub fn json(&self) -> String {
        // The domain is the reference's: position row*coset + col holds g^(row + col*blowup).
        let len = self.irs.message_length();
        let g = self.irs.evaluation_points(&[len])[0];
        let blowup = Self::log(self.irs.codeword_length() / len);
        for i in [1, len - 1, len + 1, self.irs.codeword_length() - 1] {
            let e = (i / len) | ((i % len) << blowup);
            assert_eq!(self.irs.evaluation_points(&[i])[0], g.pow([e as u64]));
        }
        format!(
            "{{\"logDomain\":{},\"logMessage\":{},\"fold\":{},\"queries\":{},\"ood\":{},\"sumcheckPow\":\"{:#x}\",\"queryPow\":\"{:#x}\",\"generator\":\"{}\"}}",
            Self::log(self.irs.codeword_length()),
            Self::log(len),
            Self::log(self.irs.interleaving_depth()),
            self.irs.in_domain_samples(),
            self.ood,
            self.sumcheck_pow.threshold,
            self.query_pow.threshold,
            word(&g),
        )
    }
}

pub fn word(x: &F) -> String {
    format!("0x{:0>64}", hex(&x.into_bigint().to_bytes_be()))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::new(), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

/// The reference keeps its per-round view private, so the grinding thresholds are recomputed here from the
/// public per-code bounds, following `whir/params/{derive,security}.rs` (standard mode). `layout` then checks
/// the result against what the reference prints for the same parameters.
fn grind(spec: &Params, analytic: f64) -> PowConfig {
    let (target, analytic) = (Bits::new(f64::from(spec.bits)), Bits::new(analytic.max(0.0)));
    let mut pow = PowConfig::grind_to(target, analytic, spec.hash).expect("grindable");
    if analytic + pow.difficulty() < target {
        pow.threshold = pow.threshold.saturating_sub(1);
    }
    pow
}

pub fn layout(config: &ProtocolConfig<M>) -> Vec<Code> {
    let spec = config.params();
    let field = F::field_size_bits();
    let irs = |size: usize, rate: u32, fold: usize| {
        IrsConfig::<M>::new(IrsParams {
            security_target: f64::from(spec.bits - spec.pow),
            decoding_regime: spec.regime,
            hash_id: spec.hash,
            num_vectors: 1,
            vector_size: size,
            interleaving_depth: 1 << fold,
            rate: 2f64.powf(-f64::from(rate)),
            mode: IrsMode::Standard,
        })
    };
    let (mut vars, mut rate, mut k) = (spec.size.ilog2() as usize, spec.rate, spec.folds[0]);
    let mut codes = Vec::new();
    while vars >= k + spec.folds[1] {
        codes.push(irs(1 << vars, rate, k));
        vars -= k;
        rate += k as u32 - 1;
        k = spec.folds[1];
    }
    codes.push(irs(1 << vars, rate, 0));
    assert_eq!(codes.last(), Some(config.final_commit()), "layout differs from the reference");

    let mut shown = config.to_string().lines().next().unwrap().to_owned() + "\n";
    let mut out = Vec::new();
    for (i, source) in codes.iter().enumerate() {
        let identity = field - source.list_size().log2() - 1.0;
        let sumcheck_pow = grind(spec, source.rbr_soundness_fold_prox_gaps().min(identity));
        let mut ood = 0;
        let query_bits = codes.get(i + 1).map_or_else(
            || source.rbr_queries(),
            |target| {
                let list = target.list_size();
                let per_sample = field - ((source.message_length() - 1) as f64).log2();
                ood = (1..=32usize)
                    .find(|&t| {
                        t as f64 * per_sample - (list * (list - 1.0) / 2.0).log2() >= f64::from(spec.bits)
                    })
                    .unwrap();
                let count = source.in_domain_samples() * source.interleaving_depth() + ood;
                source.rbr_queries().min(field - (count as f64).log2() - list.log2())
            },
        );
        let code = Code { irs: source.clone(), ood, sumcheck_pow, query_pow: grind(spec, query_bits) };
        let last = i + 1 == codes.len();
        let rounds = if last { source.vector_size() } else { source.interleaving_depth() }.ilog2();
        let sumcheck = SumcheckConfig::<F>::new(source.vector_size(), sumcheck_pow, rounds as usize, SumcheckMode::Standard);
        if last {
            let _ = writeln!(shown, "Final:\n  commit   {source}\n  sumcheck {sumcheck}");
        } else {
            let _ = writeln!(
                shown,
                "Round {i}:\n  commit   {source}\n  sumcheck {sumcheck}\n  switch   ood {ood} pow {:.2}",
                code.query_pow.difficulty()
            );
        }
        out.push(code);
    }
    assert_eq!(shown, config.to_string(), "recomputed parameters differ from the reference");
    out
}
