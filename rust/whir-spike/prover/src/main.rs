//! Proves a circuit and writes the proof as a fixture for contracts/test/WhirCircuitVerifier.t.sol.
//!
//! usage: whir-circuit-prover <circuit.json> <witness.gz> <out.json> [bits=128] [pow=20] [rate=6] [seed=N] [lie=NAME]
//!
//! Randomness comes from the operating system. `seed` replaces it so that fixtures can be regenerated: a proof
//! made with a known seed hides nothing. `lie` runs a dishonest prover, see `lie` below.

use std::{collections::HashMap, env, fs, time::Instant};

use ark_ff::{Field, PrimeField};
use rand::{rngs::StdRng, SeedableRng};
use whir_circuit_prover::{
    argument::{config, fixture, prove, verify, Lie, Statement},
    circuit::{parse_witness, Circuit, Form},
};
use whir_sol_fixtures::F;

/// Turns an honest vector and statement into a dishonest one. Returns the prover's departure from the protocol and
/// the constraint families that should fail.
fn lie(name: &str, c: &Circuit, w: &mut [F], statement: &mut Statement) -> (Lie, Vec<&'static str>) {
    let [sbox, digit, product] = c.filler();
    let (kind, which) = name.split_once(':').map_or((name, 0), |(k, i)| (k, i.parse().expect("number")));
    match kind {
        "" => (Lie::None, vec![]),
        // Cells nothing else depends on, so that only one family of constraints notices.
        "sbox" => {
            w[sbox] += F::ONE;
            (Lie::None, vec!["S-box"])
        }
        "digit" => {
            w[digit] = F::from(4);
            (Lie::None, vec!["digit"])
        }
        "product" => {
            w[product] += F::ONE;
            (Lie::None, vec!["product"])
        }
        // A range check's digit, still between 0 and 3.
        "run" => {
            let start = c.linear.iter().flat_map(|(_, runs)| runs).find(|r| r.base == 4).expect("a range check").start;
            let d = &mut w[c.digit(start)];
            *d = F::from((d.into_bigint().0[0] + 1) % 4);
            (Lie::None, vec!["linear"])
        }
        // With slots: the last range check in slot `which`'s digit rows, 16 r + which.
        "slotrun" => {
            let slot_rows = c.digit_rows / 16 * 16;
            let start = c.linear.iter().flat_map(|(_, runs)| runs).filter(|r| r.base == 4).map(|r| r.start)
                .filter(|s| s / 128 < slot_rows && s / 128 % 16 == which).last().expect("a range check in the slot");
            let d = &mut w[c.digit(start)];
            *d = F::from((d.into_bigint().0[0] + 1) % 4);
            (Lie::None, vec!["linear"])
        }
        // One side of product row `which`: a cell in no other product row.
        "side" => {
            let cell = c.products[which][2].first().expect("a cell").0;
            let elsewhere = |(i, row): (usize, &[Form; 3])| i != which && row.iter().flatten().any(|t| t.0 == cell);
            assert!(!c.products.iter().enumerate().any(elsewhere), "the cell is in other products");
            w[cell] += F::ONE;
            let linear = c.linear.iter().any(|(f, _)| f.iter().any(|t| t.0 == cell));
            (Lie::None, if linear { vec!["product", "linear"] } else { vec!["product"] })
        }
        // A correct permutation of something other than what the circuit feeds it.
        "wire" => {
            let mut input = std::array::from_fn(|i| w[c.at(c.input_row + i, which)]);
            input[0] += F::ONE;
            c.permute(w, which, input);
            // The level above a Merkle level reads its output.
            (Lie::None, if which < c.levels { vec!["product", "linear"] } else { vec!["linear"] })
        }
        // A level of a Merkle path that hashes its pair in the other order.
        "pair" => {
            let mut input = std::array::from_fn(|i| w[c.at(c.input_row + i, which)]);
            input.swap(1, 2);
            c.permute(w, which, input);
            (Lie::None, vec!["product"])
        }
        // A path bit that doesn't match the order of its pair, or the index.
        "bit" => {
            let bit = &mut w[c.at(c.digit_rows, which)];
            *bit = F::ONE - *bit;
            (Lie::None, vec!["product", "linear"])
        }
        // The cell every constant multiplies.
        "one" => {
            w[c.linear[0].0[0].0] += F::ONE;
            (Lie::None, vec!["product", "linear"])
        }
        // An honest vector under another public input.
        "input" => {
            statement.inputs[which] += F::ONE;
            (Lie::None, vec!["linear"])
        }
        "round" => (Lie::Round(which / 5, which % 5), vec![]),
        "value" => (Lie::Value(which), vec![]),
        "twin" => (Lie::Twin, vec![]),
        x => panic!("unknown lie {x}"),
    }
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let [circuit, witness, out, options @ ..] = &args[..] else {
        panic!("usage: whir-circuit-prover <circuit.json> <witness.gz> <out.json> [key=value...]")
    };
    let options: HashMap<&str, &str> = options.iter().map(|a| a.split_once('=').expect("key=value")).collect();
    let get = |k: &str, default: u32| options.get(k).map_or(default, |x| x.parse().expect("number"));
    let lying = options.get("lie").copied().unwrap_or("");

    let c = Circuit::parse(&fs::read_to_string(circuit).expect("circuit"));
    let witness = parse_witness(&fs::read(witness).expect("witness"));
    let mut rng = options.get("seed").map_or_else(StdRng::from_entropy, |s| {
        StdRng::seed_from_u64(s.parse().expect("number"))
    });
    let (bits, pow, rate) = (get("bits", 128), get("pow", 20), get("rate", 6));
    let config = config(&c, bits, pow, rate);

    let start = Instant::now();
    let mut w = c.fill(&witness, &mut rng).expect("witness");
    let filled = start.elapsed();
    let mut statement = Statement { digest: c.digest, inputs: c.public_inputs(&witness) };
    assert!(c.violations(&w, &statement.inputs).is_empty(), "the witness does not satisfy the constraints");
    let (lie, broken) = lie(lying, &c, &mut w, &mut statement);
    assert_eq!(c.violations(&w, &statement.inputs), broken, "what the lie breaks");

    let start = Instant::now();
    let proof = prove(&config, &c, &statement, &w, &mut rng, lie);
    let proved = start.elapsed();
    let start = Instant::now();
    let valid = verify(&config, &c, &statement, &proof).is_ok();
    let verified = start.elapsed();
    assert_eq!(valid, lying.is_empty(), "native verifier");

    let params = format!("bits={bits} pow={pow} rate={rate} lie={lying}");
    let json = fixture(&config, &statement, &proof, &params, valid);
    fs::write(out, json).expect("write fixture");
    let (narg, hints) = (proof.narg_string.len(), proof.hints.len());
    println!(
        "{out}: valid={valid} proof={} ({narg}+{hints}) fill={filled:.1?} prove={proved:.1?} verify={verified:.1?}",
        narg + hints
    );
}
