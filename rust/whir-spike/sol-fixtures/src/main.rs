//! Writes WHIR openings as JSON fixtures for `contracts/src/spikes/WhirSpikeVerifier.sol`.
//!
//! Same protocol, field, Merkle hash and parameters as `../wasm-bench`. The one difference is the
//! Fiat-Shamir sponge: keccak256 through spongefish's digest bridge instead of TurboSHAKE128, because the
//! EVM has an opcode for the former only. Calls the reference implementation's public API; every honest
//! proof is checked with the reference verifier before it is written.
//!
//! usage: whir-sol-fixtures <out.json> n=17 bits=128 pow=20 rate=5 fold=3 seed=1 [first=4] [cheat=value|final|zero]
//! `first` is the first round's fold when it differs from the others.

use std::{collections::HashMap, env, fmt::Write as _, fs};

use ark_ff::{AdditiveGroup, BigInteger, Field, PrimeField};
use sha3::Keccak256;
use spongefish::{derive_session_id, instantiations::Hash as DigestSponge};
use whir::{
    algebra::{
        embedding::Identity,
        fields::{Field256, FieldWithSize},
        linear_form::{Evaluate, LinearForm, MultilinearExtension},
    },
    bits::Bits,
    buffer::Buffer,
    hash,
    protocols::{
        irs_commit::{Config as IrsConfig, IrsMode, IrsParams},
        proof_of_work::{self, Config as PowConfig},
        sumcheck::{Config as SumcheckConfig, SumcheckMode},
    },
    transcript::{
        codecs::{Empty, U64},
        DomainSeparator, Encoding, Proof, ProverState, VerifierMessage, VerifierState,
    },
    DecodingRegime, Mode, Params, ProtocolConfig, RateSchedule,
};

type M = Identity<Field256>;
type F = Field256;
type Sponge = DigestSponge<Keccak256>;

const SESSION: &str = "shorproof whir-sol-spike";

/// What the Solidity verifier needs to know about one committed code and the step that opens it.
struct Code {
    irs: IrsConfig<M>,
    ood: usize,
    sumcheck_pow: PowConfig,
    query_pow: PowConfig,
}

impl Code {
    fn log(x: usize) -> u32 {
        assert!(x.is_power_of_two());
        x.ilog2()
    }

    fn json(&self) -> String {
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

fn word(x: &F) -> String {
    format!("0x{:0>64}", hex(&x.into_bigint().to_bytes_be()))
}

fn hex(bytes: &[u8]) -> String {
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

fn layout(config: &ProtocolConfig<M>) -> Vec<Code> {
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

fn main() {
    let mut args = env::args().skip(1);
    let out = args.next().expect("usage: whir-sol-fixtures <out.json> key=value...");
    let opts: HashMap<String, String> = args
        .map(|a| a.split_once('=').map(|(k, v)| (k.to_owned(), v.to_owned())).expect("key=value"))
        .collect();
    let get = |k: &str| opts[k].parse::<u64>().expect("number");
    let (n, seed) = (get("n") as usize, get("seed"));
    let first = opts.get("first").map_or(get("fold"), |x| x.parse().expect("number"));
    let cheat = opts.get("cheat").map_or("", String::as_str);

    let config = ProtocolConfig::<M>::derive(Params {
        mode: Mode::Standard,
        regime: DecodingRegime::Johnson,
        bits: get("bits") as u32,
        pow: get("pow") as u32,
        hash: hash::KECCAK,
        size: 1 << n,
        rate: get("rate") as u32,
        folds: [first as usize, get("fold") as usize],
        schedule: RateSchedule::Stepping,
    })
    .expect("valid parameters");
    let codes = layout(&config);

    let ds = DomainSeparator::protocol(&config).session(&SESSION).instance(&Empty);
    let mut tag = ds.protocol_id.to_vec();
    tag.extend_from_slice(&ds.session_id);
    let session = derive_session_id::<Sponge>(&tag);

    // The same vector as wasm-bench. The point has distinct coordinates so that a verifier with the variable
    // order wrong cannot pass.
    let vector: Vec<F> = (0..1u64 << n)
        .map(|i| F::from((i ^ seed.rotate_left(32)).wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ seed))
        .collect();
    let point: Vec<F> = (0..n as u64).map(|i| F::from(7 + i + seed).pow([101u64])).collect();
    let form = MultilinearExtension::new(point.clone());
    let forms: Vec<&dyn LinearForm<F>> = vec![&form];
    let mut value = form.evaluate(&M::default(), &vector);

    let mut ps = ProverState::<Sponge>::new(&ds);
    if cheat == "final" {
        let mut other = vector.clone();
        other[3] += F::ONE;
        value = clear_vector(&config, &codes, &mut ps, &vector, &other, &form);
    } else if cheat == "zero" {
        // Not a false claim, but the reference refuses a vector whose extension vanishes at the last point.
        let zeros = vec![F::ZERO; 1 << n];
        value = clear_vector(&config, &codes, &mut ps, &zeros, &zeros, &form);
    } else {
        if cheat == "value" {
            // An honest prover run on a false claim: hashes, grinding and openings are all in order, only the
            // claimed evaluation is wrong.
            value += F::ONE;
        }
        let committed = config.commit(&mut ps, Buffer::from(vector.as_slice()));
        let _ = config.prove(&mut ps, committed, &forms, &[value]);
    }
    let proof = ps.proof();

    let accepted = reference_accepts(&config, &ds, &proof, &forms, value);
    assert_eq!(accepted, cheat.is_empty(), "reference verifier");

    let json = format!(
        "{{\n\"params\":\"n={n} bits={} pow={} rate={} fold={} seed={seed} cheat={cheat}\",\n\"valid\":{accepted},\n\"session\":\"0x{}\",\n\"codes\":[\n{}\n],\n\"point\":[{}],\n\"value\":\"{}\",\n\"narg\":\"0x{}\",\n\"hints\":\"0x{}\"\n}}\n",
        get("bits"),
        get("pow"),
        get("rate"),
        get("fold"),
        hex(session.as_bytes()),
        codes.iter().map(Code::json).collect::<Vec<_>>().join(",\n"),
        point.iter().map(|x| format!("\"{}\"", word(x))).collect::<Vec<_>>().join(","),
        word(&value),
        hex(&proof.narg_string),
        hex(&proof.hints),
    );
    fs::write(&out, json).expect("write fixture");
    println!(
        "{out}: valid={accepted} narg={} hints={} total={}",
        proof.narg_string.len(),
        proof.hints.len(),
        proof.narg_string.len() + proof.hints.len()
    );
    print!("{config}");
    for c in &codes {
        println!(
            "  queries {} sumcheck pow {:.3} query pow {:.3}",
            c.irs.in_domain_samples(),
            f64::from(proof_of_work::difficulty(c.sumcheck_pow.threshold)),
            f64::from(proof_of_work::difficulty(c.query_pow.threshold)),
        );
    }
}

fn reference_accepts(
    config: &ProtocolConfig<M>,
    ds: &DomainSeparator<'_, Empty>,
    proof: &Proof,
    forms: &[&dyn LinearForm<F>],
    value: F,
) -> bool {
    let mut vs = VerifierState::<Sponge>::new(ds, proof);
    config
        .receive_commitment(&mut vs)
        .and_then(|c| config.verify(&mut vs, c, forms, &[value]))
        .and_then(|()| vs.check_eof())
        .is_ok()
}

/// A prover that commits to `vector` and argues about `other`. Needs a shape with no folding rounds
/// (fold > n), where the vector is sent in the clear: every step is consistent with `other`, so only the
/// comparison with the opened codeword can catch a difference. Returns the value claimed.
fn clear_vector(
    config: &ProtocolConfig<M>,
    codes: &[Code],
    ps: &mut ProverState<Sponge>,
    vector: &[F],
    other: &[F],
    form: &MultilinearExtension<F>,
) -> F {
    assert_eq!(codes.len(), 1, "needs fold > n");
    let code = &codes[0];
    let witness = config.final_commit().commit(ps, &[&Buffer::from(vector)]);
    let value = form.evaluate(&M::default(), other);

    // The claims message: U64(#forms), U64(len) and form, U64(#evaluations), evaluations.
    let encoded = form.encode();
    let mut claims = U64(1).encode().to_vec();
    claims.extend_from_slice(&U64(encoded.len() as u64).encode());
    claims.extend_from_slice(&encoded);
    claims.extend_from_slice(&U64(1).encode());
    claims.extend_from_slice(&value.encode());
    for b in &claims {
        ps.public_message(b);
    }
    let _: F = ps.verifier_message();

    ps.prover_messages(other);
    code.query_pow.prove(ps);
    let _ = config.final_commit().open(ps, &[&witness]);
    let mut covector = vec![F::ZERO; other.len()];
    form.accumulate(&mut covector, F::ONE);
    let rounds = other.len().ilog2() as usize;
    let mut sum = value;
    let _ = SumcheckConfig::<F>::new(other.len(), code.sumcheck_pow, rounds, SumcheckMode::Standard).prove(
        ps,
        &M::default(),
        Buffer::from(other),
        &mut Buffer::from(covector),
        &mut sum,
        &[],
    );
    value
}
