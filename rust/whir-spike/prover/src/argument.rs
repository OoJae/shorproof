//! The constraint argument of docs/spikes/CONSTRAINTS.md over the WHIR reference, with a keccak transcript.
//!
//! The vector W and a random twin R are committed as one vector twice as long, whose first half is W. A
//! sumcheck over the constraints ends in a claim <phi, W> = sigma. The reference then opens two claims,
//! <phi, W> = sigma and <phi, R> = sigma_R. Its first folding challenge r replaces W by (1 - r) W + r R, so
//! everything it sends from then on is about a vector that R makes uniformly random.

use std::sync::Arc;

use ark_ff::{AdditiveGroup, Field};
use rand::{Rng, RngCore};
use spongefish::derive_session_id;
use whir::{
    algebra::linear_form::{encode_tag, LinearForm},
    buffer::Buffer,
    transcript::{
        codecs::U64, DomainSeparator, Encoding, Proof, ProverState, VerificationError,
        VerificationResult, VerifierMessage, VerifierState,
    },
    DecodingRegime, Mode, Params, ProtocolConfig, RateSchedule,
};
use whir_sol_fixtures::{evm_hints, evm_keccak, hex, layout, word, Code, Sponge, F, M};

use crate::circuit::{eval, Circuit, BLOCKS, PADS_PER_COLUMN, SBOXES};

pub const SESSION: &str = "shorproof whir-circuit-spike";

/// What a proof is about: the circuit and its public inputs.
pub struct Statement {
    pub digest: [u8; 32],
    pub inputs: Vec<F>,
}

impl Encoding for Statement {
    type Encoded = Vec<u8>;

    fn encode(&self) -> Vec<u8> {
        let mut out = self.digest.to_vec();
        self.inputs.iter().for_each(|x| out.extend_from_slice(x.encode().as_ref()));
        out
    }
}

/// The WHIR parameters for a circuit's vector beside its twin. The first fold is one larger than the others, so
/// that W's 8 Merkle columns and the twin's 8 share their rows.
pub fn config(circuit: &Circuit, bits: u32, pow: u32, rate: u32) -> ProtocolConfig<M> {
    ProtocolConfig::derive(Params {
        mode: Mode::Standard,
        regime: DecodingRegime::Johnson,
        bits,
        pow,
        hash: evm_keccak(),
        size: 2 << circuit.n,
        rate,
        folds: [4, 3],
        schedule: RateSchedule::Stepping,
    })
    .expect("valid parameters")
}

/// A proof in the format contracts/test/WhirCircuitVerifier.t.sol reads. `params` is only a label.
pub fn fixture(config: &ProtocolConfig<M>, statement: &Statement, proof: &Proof, params: &str, valid: bool) -> String {
    let ds = domain(config, statement);
    let session = derive_session_id::<Sponge>(&[&ds.protocol_id[..], &ds.session_id].concat());
    format!(
        "{{\n\"params\":\"{params}\",\n\"valid\":{valid},\n\"session\":\"0x{}\",\n\"codes\":[\n{}\n],\n\"inputs\":[\n{}\n],\n\"narg\":\"0x{}\",\n\"hints\":\"0x{}\"\n}}\n",
        hex(session.as_bytes()),
        layout(config).iter().map(Code::json).collect::<Vec<_>>().join(",\n"),
        statement.inputs.iter().map(|x| format!("\"{}\"", word(x))).collect::<Vec<_>>().join(",\n"),
        hex(&proof.narg_string),
        hex(&evm_hints(&proof.hints)),
    )
}

pub fn domain<'a>(config: &ProtocolConfig<M>, statement: &'a Statement) -> DomainSeparator<'a, Statement> {
    DomainSeparator::protocol(config).session(&SESSION).instance(statement)
}

/// phi on one half of the committed vector: the first for W, the second for R.
#[derive(Clone)]
struct Phi {
    phi: Arc<Vec<F>>,
    half: usize,
}

impl Encoding for Phi {
    type Encoded = Vec<u8>;

    /// Only a name: the transcript already fixes everything phi is computed from.
    fn encode(&self) -> Vec<u8> {
        let mut out = Vec::new();
        encode_tag(&mut out, "shorproof/phi");
        out.extend_from_slice(&U64(self.half as u64).encode());
        out
    }
}

impl LinearForm<F> for Phi {
    fn size(&self) -> usize {
        2 * self.phi.len()
    }

    /// From the dense vector. The contract gets the same value from the circuit's table.
    fn mle_evaluate(&self, point: &[F]) -> F {
        let mut v = self.phi.to_vec();
        for r in &point[1..] {
            fold(&mut v, *r);
        }
        v[0] * if self.half == 0 { F::ONE - point[0] } else { point[0] }
    }

    fn accumulate(&self, accumulator: &mut [F], scalar: F) {
        let len = self.phi.len();
        for (a, x) in accumulator[self.half * len..][..len].iter_mut().zip(self.phi.iter()) {
            *a += scalar * x;
        }
    }
}

/// eq(r, b) for every b, first coordinate most significant.
fn eq_table(r: &[F]) -> Vec<F> {
    let mut t = vec![F::ONE];
    for &x in r {
        t = t.iter().flat_map(|&y| [y * (F::ONE - x), y * x]).collect();
    }
    t
}

/// Fix a multilinear table's first variable to r.
fn fold(v: &mut Vec<F>, r: F) {
    let half = v.len() / 2;
    let (lo, hi) = v.split_at_mut(half);
    lo.iter_mut().zip(hi).for_each(|(a, b)| *a += r * (*b - *a));
    v.truncate(half);
}

/// d (d - 1) (d - 2) (d - 3)
fn digit(d: F) -> F {
    d * (d - F::ONE) * (d - F::from(2)) * (d - F::from(3))
}

/// c0 + c1 x + ... for coefficients c.
fn horner(c: &[F], x: F) -> F {
    c.iter().rev().fold(F::ZERO, |acc, &v| acc * x + v)
}

fn powers<const N: usize>(x: F) -> [F; N] {
    let mut p = F::ONE;
    std::array::from_fn(|_| {
        let now = p;
        p *= x;
        now
    })
}

/// The sumcheck's tables: S-box inputs and outputs by (block, S-box), digits by (block, row), and the three
/// sides of each product row. All are linear in W.
fn tables(c: &Circuit, w: &[F]) -> [Vec<F>; 6] {
    let (mut input, mut output) = (vec![F::ZERO; BLOCKS * 128], vec![F::ZERO; BLOCKS * 128]);
    for p in 0..BLOCKS {
        c.walk(std::array::from_fn(|i| w[c.at(c.input_row + i, p)]), true, |k, x| {
            let y = w[c.at(c.sbox_row + k, p)];
            (input[p * 128 + k], output[p * 128 + k]) = (x, y);
            y
        });
    }
    let columns = 1 << c.log_digit_rows;
    let mut digits = vec![F::ZERO; BLOCKS * columns];
    for (p, j) in (0..BLOCKS).flat_map(|p| (0..c.digit_rows).map(move |j| (p, j))) {
        digits[p * columns + j] = w[c.at(j, p)];
    }
    let side = |i: usize| {
        let mut t: Vec<F> = c.products.iter().map(|row| eval(&row[i], w)).collect();
        t.resize(1 << c.log_products, F::ZERO);
        t
    };
    [input, output, digits, side(0), side(1), side(2)]
}

/// The constraints at one point, given the six tables' values there.
fn constraints(v: &[F; 6], lambda: F) -> F {
    let [input, output, d, a, b, c] = *v;
    input.square().square() * input - output + lambda * (digit(d) + lambda * (a * b - c))
}

/// Coefficients 1 to 5 of one round's polynomial, before the mask. A table shorter than this round's domain
/// only adds to the constant coefficient, which the verifier works out from its claim.
fn round_polynomial(t: &[Vec<F>; 6], eq: &[F], lambda: F) -> [F; 5] {
    let half = eq.len();
    let live = |i: usize| t[i].len() == 2 * half;
    let line = |i: usize, x: usize| (t[i][x], t[i][x + half] - t[i][x]);
    let mut c = [F::ZERO; 5];
    let mut add = |e: F, terms: [F; 5]| c.iter_mut().zip(terms).for_each(|(c, t)| *c += e * t);
    for (x, &e) in eq.iter().enumerate() {
        if live(0) {
            let ((a, d), (_, out)) = (line(0, x), line(1, x));
            let (a2, d2) = (a.square(), d.square());
            let (a3, d3) = (a2 * a, d2 * d);
            let ten = |v: F| (v.double().double() + v).double();
            add(e, [F::from(5) * a3 * a * d - out, ten(a3 * d2), ten(a2 * d3), F::from(5) * a * d3 * d, d3 * d2]);
        }
        if live(2) {
            // d^4 - 6 d^3 + 11 d^2 - 6 d along d = a + X b
            let (a, b) = line(2, x);
            let (a2, b2) = (a.square(), b.square());
            let (six, eleven) = (F::from(6), F::from(11));
            let c1 = b * (a2 * a.double().double() - F::from(18) * a2 + F::from(22) * a - six);
            let c2 = b2 * (six * a2 - F::from(18) * a + eleven);
            let c3 = b2 * b * (a.double().double() - six);
            add(e * lambda, [c1, c2, c3, b2.square(), F::ZERO]);
        }
        if live(3) {
            let ((a, da), (b, db), (_, dc)) = (line(3, x), line(4, x), line(5, x));
            add(e * lambda.square(), [a * db + b * da - dc, da * db, F::ZERO, F::ZERO, F::ZERO]);
        }
    }
    c
}

/// The challenges that fix phi.
struct Challenges {
    point: Vec<F>,
    eta: F,
    gamma: F,
    beta: F,
}

/// phi, entry by entry: gamma^0..2 for the S-box inputs, outputs and digits, gamma^3..5 for the products'
/// sides, gamma^6 for the mask, and gamma^7 beta^j for linear row j.
fn phi(c: &Circuit, ch: &Challenges) -> Vec<F> {
    let mut phi = vec![F::ZERO; 1 << c.n];
    let g: [F; 8] = powers(ch.gamma);
    let last = |k: u32| &ch.point[ch.point.len() - k as usize..];
    let add = |phi: &mut Vec<F>, f: &crate::circuit::Form, w: F| f.iter().for_each(|&(i, v)| phi[i] += w * v);

    // S-box inputs, by the linear map's columns: one walk per cell of a block.
    let (blocks, boxes) = (eq_table(&last(14)[..7]), eq_table(last(7)));
    let rows: Vec<usize> = (c.input_row..c.input_row + 4).chain(c.sbox_row..c.sbox_row + SBOXES).collect();
    for s in rows {
        let mut weight = F::ZERO;
        let unit = |hit: bool| if hit { F::ONE } else { F::ZERO };
        c.walk(std::array::from_fn(|i| unit(s == c.input_row + i)), false, |k, x| {
            weight += boxes[k] * x;
            unit(s == c.sbox_row + k)
        });
        if s < c.sbox_row + SBOXES {
            weight += g[1] * boxes[s - c.sbox_row];
        }
        (0..BLOCKS).for_each(|p| phi[c.at(s, p)] += blocks[p] * weight);
    }
    // The round constants multiply the cell fixed to 1.
    let constants: F = boxes.iter().zip(&c.round_constants).map(|(a, b)| *a * b).sum();
    phi[c.linear[0].0[0].0] += constants;

    let digits = eq_table(last(7 + c.log_digit_rows));
    for (p, j) in (0..BLOCKS).flat_map(|p| (0..c.digit_rows).map(move |j| (p, j))) {
        phi[c.at(j, p)] += g[2] * digits[(p << c.log_digit_rows) + j];
    }
    for (row, e) in c.products.iter().zip(eq_table(last(c.log_products))) {
        row.iter().zip(&g[3..6]).for_each(|(f, g)| add(&mut phi, f, e * g));
    }
    phi[c.mask[0]] += g[6] * ch.eta;
    for (cells, x) in c.mask[1..].chunks(5).zip(&ch.point) {
        let mut w = g[6] * ch.eta;
        for &cell in cells {
            w *= x;
            phi[cell] += w;
        }
    }
    let mut w = g[7];
    for (f, runs) in &c.linear {
        add(&mut phi, f, w);
        for r in runs {
            let mut v = w * r.weight;
            for j in 0..1 << r.log {
                phi[c.digit(r.start + j)] += v;
                v *= F::from(r.base);
            }
        }
        w *= ch.beta;
    }
    phi
}

/// What <phi, W> has to be: the six values the prover claims, the mask's value that the sumcheck's last equation
/// asks for, and the rows with a known value (the fixed cell, then the public inputs).
fn sigma(values: &[F; 6], claim: F, lambda: F, ch: &Challenges, inputs: &[F]) -> F {
    let g: [F; 8] = powers(ch.gamma);
    let known: Vec<F> = [F::ONE].iter().chain(inputs).copied().collect();
    let mask = claim - constraints(values, lambda);
    values.iter().zip(&g).map(|(v, g)| *v * g).sum::<F>() + g[6] * mask + g[7] * horner(&known, ch.beta)
}

/// Departures from the protocol, for the rejection tests. Everything else the prover does is honest.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Lie {
    None,
    /// Change coefficient `1 + .1` of round `.0`.
    Round(usize, usize),
    /// Change one of the six final values.
    Value(usize),
    /// Change the twin's claim.
    Twin,
}

/// Prove that `w` satisfies the circuit's constraints with the statement's public inputs. It doesn't check that
/// first: callers use `Circuit::violations`.
pub fn prove(
    config: &ProtocolConfig<M>,
    c: &Circuit,
    statement: &Statement,
    w: &[F],
    rng: &mut impl RngCore,
    lie: Lie,
) -> Proof {
    // Opened rows of W look random only while there are no more of them than random cells per column.
    assert!(layout(config)[0].irs.in_domain_samples() <= PADS_PER_COLUMN, "too many queries to hide the witness");
    let mut ps = ProverState::<Sponge>::new(&domain(config, statement));
    let twin: Vec<F> = (0..w.len()).map(|_| rng.gen()).collect();
    let committed = config.commit(&mut ps, Buffer::from([w, &twin].concat()));

    let tau: Vec<F> = ps.verifier_message_vec(c.rounds);
    let lambda: F = ps.verifier_message();
    let mask: Vec<F> = c.mask.iter().map(|&i| w[i]).collect();
    // The mask g0 + sum_j (g_j1 x_j + ... + g_j5 x_j^5), summed over the cube with eq(tau, x).
    let ends = |j: usize| tau[j] * mask[1 + 5 * j..][..5].iter().sum::<F>();
    ps.prover_message(&(mask[0] + (0..c.rounds).map(ends).sum::<F>()));
    let eta: F = ps.verifier_message();

    let mut t = tables(c, w);
    let mut point = Vec::with_capacity(c.rounds);
    let mut claim = eta * (mask[0] + (0..c.rounds).map(ends).sum::<F>());
    for i in 0..c.rounds {
        let mut p = round_polynomial(&t, &eq_table(&tau[i + 1..]), lambda);
        p.iter_mut().zip(&mask[1 + 5 * i..]).for_each(|(p, g)| *p += eta * g);
        if let Lie::Round(round, k) = lie {
            p[k] += F::from(round == i);
        }
        ps.prover_messages(&p);
        let r: F = ps.verifier_message();
        claim = next_claim(claim, tau[i], &p, r);
        t.iter_mut().filter(|t| t.len() == 1 << (c.rounds - i)).for_each(|t| fold(t, r));
        point.push(r);
    }
    let mut values = t.map(|t| t[0]);
    if let Lie::Value(i) = lie {
        values[i] += F::ONE;
    }
    ps.prover_messages(&values);

    let ch = Challenges { point, eta, gamma: ps.verifier_message(), beta: ps.verifier_message() };
    let sigma = sigma(&values, claim, lambda, &ch, &statement.inputs);
    let phi = Arc::new(phi(c, &ch));
    let sigma_twin = phi.iter().zip(&twin).map(|(a, b)| *a * b).sum::<F>() + F::from(lie == Lie::Twin);
    ps.prover_message(&sigma_twin);
    let forms = [0, 1].map(|half| Phi { phi: phi.clone(), half });
    let _ = config.prove(&mut ps, committed, &[&forms[0], &forms[1]], &[sigma, sigma_twin]);
    ps.proof()
}

/// The claim after a round: (1 - tau) p(0) + tau p(1) = claim gives the constant coefficient.
fn next_claim(claim: F, tau: F, p: &[F], r: F) -> F {
    claim - tau * p.iter().sum::<F>() + r * horner(p, r)
}

/// The same checks as the contract's, with the reference's verifier and phi evaluated from its dense vector.
pub fn verify(config: &ProtocolConfig<M>, c: &Circuit, statement: &Statement, proof: &Proof) -> VerificationResult<()> {
    let mut vs = VerifierState::<Sponge>::new(&domain(config, statement), proof);
    let commitment = config.receive_commitment(&mut vs)?;
    let tau: Vec<F> = vs.verifier_message_vec(c.rounds);
    let lambda: F = vs.verifier_message();
    let total: F = vs.prover_message()?;
    let eta: F = vs.verifier_message();
    let mut claim = eta * total;
    let mut point = Vec::with_capacity(c.rounds);
    for tau in tau {
        let p: Vec<F> = vs.prover_messages_vec(5)?;
        let r = vs.verifier_message();
        claim = next_claim(claim, tau, &p, r);
        point.push(r);
    }
    let values: [F; 6] = vs.prover_messages_vec(6)?.try_into().map_err(|_| VerificationError)?;
    let ch = Challenges { point, eta, gamma: vs.verifier_message(), beta: vs.verifier_message() };
    let sigma = sigma(&values, claim, lambda, &ch, &statement.inputs);
    let sigma_twin: F = vs.prover_message()?;
    let phi = Arc::new(phi(c, &ch));
    let forms = [0, 1].map(|half| Phi { phi: phi.clone(), half });
    config.verify(&mut vs, commitment, &[&forms[0], &forms[1]], &[sigma, sigma_twin])?;
    vs.check_eof()
}
