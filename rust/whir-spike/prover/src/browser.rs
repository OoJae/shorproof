//! The prover in a browser: web/worker.js calls this. The same code as the native program, so a proof made with a
//! given seed is the same in both, byte for byte.

use rand::{rngs::StdRng, SeedableRng};
use wasm_bindgen::prelude::*;
use whir::ProtocolConfig;
use whir_sol_fixtures::M;

use crate::{
    argument::{config, fixture, prove, verify, Lie, Statement},
    circuit::{parse_witness, Circuit},
};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = performance)]
    fn now() -> f64;
    #[wasm_bindgen(js_namespace = console)]
    fn error(message: &str);
}

/// `initThreadPool(n)` starts n Web Workers for rayon. Call it once, after the module is ready.
#[cfg(feature = "parallel")]
pub use wasm_bindgen_rayon::init_thread_pool;

#[wasm_bindgen(start)]
fn start() {
    std::panic::set_hook(Box::new(|info| error(&info.to_string())));
}

/// A circuit and the parameters to prove it with.
#[wasm_bindgen]
pub struct Prover {
    circuit: Circuit,
    config: ProtocolConfig<M>,
    params: String,
}

/// A proof that the native verifier accepted, and how long each step took in milliseconds.
#[wasm_bindgen(getter_with_clone)]
pub struct Proved {
    /// Parsing the witness and filling the vector from it.
    pub fill_ms: f64,
    /// Checking every constraint on the vector.
    pub check_ms: f64,
    pub prove_ms: f64,
    pub verify_ms: f64,
    pub proof_bytes: usize,
    /// What contracts/test/WhirCircuitVerifier.t.sol reads.
    pub fixture: String,
}

#[wasm_bindgen]
impl Prover {
    /// `circuit` is a file that ../constraints/run.sh wrote.
    #[wasm_bindgen(constructor)]
    pub fn new(circuit: &str, bits: u32, pow: u32, rate: u32) -> Self {
        let circuit = Circuit::parse(circuit);
        let config = config(&circuit, bits, pow, rate);
        Self { circuit, config, params: format!("bits={bits} pow={pow} rate={rate} lie=") }
    }

    /// Proves the witness that noir_js or `nargo execute` wrote. Randomness comes from the browser; a `seed`
    /// replaces it so that a proof can be repeated, and such a proof hides nothing.
    pub fn prove(&self, witness: &[u8], seed: Option<u32>) -> Proved {
        let mut rng = seed.map_or_else(StdRng::from_entropy, |s| StdRng::seed_from_u64(s.into()));
        let c = &self.circuit;
        let t0 = now();
        let witness = parse_witness(witness);
        let w = c.fill(&witness, &mut rng).expect("witness");
        let statement = Statement { digest: c.digest, inputs: c.public_inputs(&witness) };
        let t1 = now();
        assert!(c.violations(&w, &statement.inputs).is_empty(), "the witness does not satisfy the constraints");
        let t2 = now();
        let proof = prove(&self.config, c, &statement, &w, &mut rng, Lie::None);
        let t3 = now();
        verify(&self.config, c, &statement, &proof).expect("valid proof");
        let t4 = now();
        Proved {
            fill_ms: t1 - t0,
            check_ms: t2 - t1,
            prove_ms: t3 - t2,
            verify_ms: t4 - t3,
            proof_bytes: proof.narg_string.len() + proof.hints.len(),
            fixture: fixture(&self.config, &statement, &proof, &self.params, true),
        }
    }
}
