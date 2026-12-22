//! A circuit as ../constraints/model.py writes it: the table the contract stores, which defines the constraints,
//! and the steps that fill the witness vector from a circuit witness (`nargo execute`).
//!
//! The constraints come from the table's bytes and nothing else, so the prover and the contract read the same
//! definition. The steps are only advice: a mistake in them gives a vector that `Circuit::violations` reports.

use std::{collections::HashMap, io::Read};

use ark_ff::{AdditiveGroup, BigInteger, Field, PrimeField};
use rand::{Rng, RngCore};
use serde_json::Value;
use sha3::{Digest, Keccak256};
use whir_sol_fixtures::F;

/// Poseidon2 permutations per vector, one per block.
pub const BLOCKS: usize = 128;
/// S-boxes per permutation: 8 full rounds of 4 and 56 partial ones.
pub const SBOXES: usize = 88;
/// Rows of random cells at the end of every Merkle column.
const PAD_ROWS: usize = 3;
/// So many random cells end each of the 8 columns that hold W.
pub const PADS_PER_COLUMN: usize = PAD_ROWS * BLOCKS / 8;

/// A Merkle path has this many levels.
const DEPTH: usize = 32;
/// A permutation's outputs, by its last four S-boxes.
const OUTPUTS: [[u64; 4]; 4] = [[5, 7, 1, 3], [4, 6, 1, 1], [1, 3, 5, 7], [1, 1, 4, 6]];

/// (position in the vector, coefficient) pairs. Constants multiply the cell that is fixed to 1.
pub type Form = Vec<(usize, F)>;

/// A row of slot 0 that stands for the same row of every slot k: (kind, row, block, coefficient), the kind being 0
/// for the cell (row, block), 1 for row `row` of block 16 `block` + k, 2 for row 16 `row` + k of block `block`, and 3
/// for a constant.
type Template = Vec<(usize, usize, usize, F)>;

/// A circuit can have this many slots with the same constraints, which the table lists once.
const SLOTS: usize = 16;

/// 2^log cells in a row, the j-th weighted by `weight * base^j`: digits in base 4, or the bits of a Merkle index.
#[derive(Clone)]
pub struct Run {
    pub start: usize,
    pub log: u32,
    pub weight: F,
    pub base: u64,
}

enum Step {
    One(usize),
    Witness(usize, u32),
    Linear(usize, Form),
    Product(usize, Form, Form),
    Equals(usize, Form, F),
    Random(usize),
    Digits(Form, Vec<(usize, usize)>),
    Permutation(usize, Vec<Form>, Vec<u32>),
    /// A level of a Merkle path: its block, the pair it hashes and the outputs.
    Level(usize, [u32; 2], Vec<u32>),
}

pub struct Circuit {
    /// log2 of the vector's length.
    pub n: usize,
    /// Rounds of the constraint sumcheck.
    pub rounds: usize,
    /// Binds the proof to this table: keccak of the diagonal, the shape and the table's hash.
    pub digest: [u8; 32],
    pub digit_rows: usize,
    pub log_digit_rows: u32,
    pub log_products: u32,
    /// First S-box row and first input row.
    pub sbox_row: usize,
    pub input_row: usize,
    pub round_constants: Vec<F>,
    diagonal: [F; 4],
    /// A * B = C.
    pub products: Vec<[Form; 3]>,
    /// form + runs = 0, except the first rows: the fixed cell is 1 and the next ones are the public inputs.
    /// Both lists are written out in full: the contract has closed forms for the Merkle levels and the wires.
    pub linear: Vec<(Form, Vec<Run>)>,
    /// The sumcheck mask's coefficients: the constant, then five per variable.
    pub mask: Vec<usize>,
    /// Circuit witness numbers of the public inputs.
    public: Vec<u32>,
    steps: Vec<Step>,
    /// Merkle levels, which have the first blocks.
    pub levels: usize,
    /// The first and the last input of every level's permutation.
    node_constants: [F; 2],
    permutations: usize,
    digits: usize,
    /// With slots, the digit cells in no range check, which are not in one stretch.
    free_digits: Option<Vec<usize>>,
}

pub fn parse(hex: &str) -> F {
    let digits = hex.trim_start_matches("0x");
    let bytes: Vec<u8> = (0..digits.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&digits[i..i + 2], 16).expect("hex"))
        .collect();
    canonical(&bytes)
}

/// 32 big-endian bytes that have to be below the modulus.
fn canonical(bytes: &[u8]) -> F {
    let x = F::from_be_bytes_mod_order(bytes);
    assert_eq!(x.into_bigint().to_bytes_be(), bytes, "not a reduced field element");
    x
}

fn number(v: &Value) -> usize {
    v.as_u64().expect("number") as usize
}

fn array(v: &Value) -> &[Value] {
    v.as_array().expect("array")
}

fn form(v: &Value) -> Form {
    let coefficient = |x: &Value| x.as_str().map_or_else(|| F::from(number(x) as u64), parse);
    array(v).iter().map(|t| (number(&t[0]), coefficient(&t[1]))).collect()
}

struct Reader<'a>(&'a [u8]);

impl Reader<'_> {
    fn uint(&mut self, bytes: usize) -> usize {
        let (head, tail) = self.0.split_at(bytes);
        self.0 = tail;
        head.iter().fold(0, |x, b| x << 8 | usize::from(*b))
    }

    fn element(&mut self) -> F {
        let (head, tail) = self.0.split_at(32);
        self.0 = tail;
        canonical(head)
    }
}

impl Circuit {
    pub fn parse(json: &str) -> Self {
        let j: Value = serde_json::from_str(json).expect("json");
        let n = number(&j["n"]);
        let shape: Vec<usize> = array(&j["shape"]).iter().map(number).collect();
        let [coefs, products, log_products, linear, digit_rows, log_digit_rows, sbox_row, input_row, masks, mask0, one, inputs, levels, wired, ranged, ref slot @ ..] =
            shape[..]
        else {
            panic!("shape")
        };
        let linear_rows = linear;
        // A slot's product rows; a shape without slots leaves the field out.
        let slots = match slot {
            [] => 0,
            [x] if *x != 0 => *x,
            _ => panic!("shape"),
        };
        let diag: Vec<F> = array(&j["diag"]).iter().map(|x| parse(x.as_str().expect("hex"))).collect();
        let hex = j["table"].as_str().expect("hex").trim_start_matches("0x");
        let table: Vec<u8> =
            (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).expect("hex")).collect();

        let mut digest = Keccak256::new();
        for d in &diag {
            digest.update(d.into_bigint().to_bytes_be());
        }
        // The shape as the contract packs it: 16 bits per field, the first one lowest.
        let mut packed = [0u8; 32];
        for (i, &x) in shape.iter().enumerate() {
            packed[30 - 2 * i..32 - 2 * i].copy_from_slice(&u16::try_from(x).expect("16 bits").to_be_bytes());
        }
        digest.update(packed);
        digest.update(Keccak256::digest(&table));

        let mut r = Reader(&table);
        let round_constants: Vec<F> = (0..SBOXES).map(|_| r.element()).collect();
        let values: Vec<F> = (0..coefs).map(|_| r.element()).collect();
        let one = index(n, one / BLOCKS, one % BLOCKS);
        let minus = |f: &Form, k: u64| f.iter().map(|&(c, v)| (c, -v * F::from(k))).collect::<Form>();
        let output = |p: usize, i: usize, v: F| {
            (0..4).map(move |k| (index(n, sbox_row + SBOXES - 4 + k, p), v * F::from(OUTPUTS[i][k])))
        };
        let rows = 1 << (n - 7);
        // The last four S-boxes' rows stand for the permutation's four outputs.
        let entry = |f: &mut Form, row: usize, p: usize, v: F| {
            assert!(row < rows && p < BLOCKS, "cell");
            match row.checked_sub(sbox_row + SBOXES - 4) {
                Some(i) if i < 4 => f.extend(output(p, i, v)),
                _ => f.push((index(n, row, p), v)),
            }
        };
        let read_form = |r: &mut Reader| -> Form {
            let head = r.uint(1);
            let mut f = Form::new();
            if head & 0x80 != 0 {
                f.push((one, values[r.uint(2)]));
            }
            for _ in 0..head & 0x7f {
                let t = r.uint(3);
                entry(&mut f, t >> 16, t >> 9 & 0x7f, values[t & 0x1ff]);
            }
            f
        };
        let read_forms = |r: &mut Reader, count: usize| -> Vec<Form> { (0..count).map(|_| read_form(r)).collect() };
        let read_template = |r: &mut Reader| -> Template {
            let head = r.uint(1);
            let mut f = Template::new();
            if head & 0x80 != 0 {
                f.push((3, 0, 0, values[r.uint(2)]));
            }
            for _ in 0..head & 0x7f {
                let t = r.uint(4);
                assert!(t >> 30 < 3, "kind");
                f.push((t >> 30, t >> 16 & 0x3fff, t >> 9 & 0x7f, values[t & 0x1ff]));
            }
            f
        };
        let read_templates =
            |r: &mut Reader, count: usize| -> Vec<Template> { (0..count).map(|_| read_template(r)).collect() };
        // Slot k's copy of slot 0's row.
        let copy = |t: &Template, k: usize| -> Form {
            let mut f = Form::new();
            for &(kind, s, p, v) in t {
                match kind {
                    0 => entry(&mut f, s, p, v),
                    1 => entry(&mut f, s, SLOTS * p + k, v),
                    2 => entry(&mut f, SLOTS * s + k, p, v),
                    _ => f.push((one, v)),
                }
            }
            f
        };
        // Runs, and whether they start in row 16 r + k of a slot.
        let read_runs = |r: &mut Reader| -> Vec<(bool, Run)> {
            let mut runs = vec![];
            loop {
                let (start, kind, weight) = (r.uint(2), r.uint(1), values[r.uint(2)]);
                let base = if kind & 8 == 0 { 4 } else { 2 };
                runs.push((kind & 0x10 != 0, Run { start, log: kind as u32 & 7, weight, base }));
                if kind & 0x80 != 0 {
                    return runs;
                }
            }
        };

        assert!(levels == 0 || levels == 2 * DEPTH, "two Merkle paths or none");
        assert!(slots == 0 || (levels == 0 && wired % SLOTS == 0), "slots");
        let (slot_rest, slot_ranged) = if slots == 0 { (0, 0) } else { (r.uint(1), r.uint(1)) };
        let leaves = read_forms(&mut r, levels / DEPTH);
        let first = if slots == 0 { 2 * levels } else { SLOTS * slots };
        let rest = products - first;
        let sides = [read_forms(&mut r, rest), read_forms(&mut r, rest), read_forms(&mut r, rest)];
        // Without slots, the wires' rows are in the table; with them, the slot block has them.
        let slot_wires = if slots == 0 { 0 } else { wired };
        let slot_linear = 4 * slot_wires + SLOTS * (slot_rest + slot_ranged);
        let mut linear_forms = read_forms(&mut r, linear - 2 * levels - slot_linear);
        let shared_runs: Vec<Vec<(bool, Run)>> = (0..ranged).map(|_| read_runs(&mut r)).collect();
        // The slot block: slot 0's product rows, its wires and its linear rows.
        let slot_sides = [(); 3].map(|_| read_templates(&mut r, slots));
        let wire_templates = read_templates(&mut r, 4 * slot_wires / SLOTS);
        let slot_rows = read_templates(&mut r, slot_rest + slot_ranged);
        let slot_runs: Vec<Vec<(bool, Run)>> = (0..slot_ranged).map(|_| read_runs(&mut r)).collect();
        assert!(shared_runs.iter().flatten().all(|(relative, _)| !relative), "a shared row's run in a slot's rows");
        assert!(slot_runs.iter().flatten().all(|(relative, _)| *relative), "a slot's run outside its rows");

        // Level p: bit (left + right - 2 node) = left - node, and the bit is 0 or 1. Its node is the first output of
        // the level below, or the leaf.
        let cell = |row: usize, p: usize| (index(n, row, p), F::ONE);
        let mut products: Vec<[Form; 3]> = (0..levels)
            .map(|p| {
                let node = if p % DEPTH == 0 { leaves[p / DEPTH].clone() } else { output(p - 1, 0, F::ONE).collect() };
                let (left, right) = (cell(input_row + 1, p), cell(input_row + 2, p));
                let pair = [vec![left, right], minus(&node, 2)].concat();
                [vec![cell(digit_rows, p)], pair, [vec![left], minus(&node, 1)].concat()]
            })
            .collect();
        products.extend((0..levels).map(|p| {
            let bit = cell(digit_rows, p);
            [vec![bit], vec![bit, (one, -F::ONE)], vec![]]
        }));
        // Product row 16 t + k is slot k's row t.
        for t in 0..slots {
            products.extend((0..SLOTS).map(|k| slot_sides.each_ref().map(|side| copy(&side[t], k))));
        }
        let [a, b, c] = sides;
        products.extend(a.into_iter().zip(b).zip(c).map(|((a, b), c)| [a, b, c]));

        // The values the table leaves out: each level's constant inputs, and the other permutations' input cells.
        let known = 1 + inputs;
        let input = |i: usize, p: usize| (index(n, input_row + i, p), -F::ONE);
        for (i, f) in linear_forms[known..known + 4 * (wired - slot_wires)].iter_mut().enumerate() {
            f.push(input(i % 4, levels + i / 4));
        }
        // Permutation 16 j + k is slot k's permutation j.
        let (copy, wire_templates) = (&copy, &wire_templates);
        let wires = (0..slot_wires).flat_map(|p| {
            let (j, k) = (p / SLOTS, p % SLOTS);
            (0..4).map(move |i| [copy(&wire_templates[4 * j + i], k), vec![input(i, p)]].concat())
        });
        let node_constants = if levels == 0 { [F::ZERO; 2] } else { [values[1], values[2]] };
        let constants = [(0, node_constants[0]), (3, node_constants[1])];
        let uniform = constants
            .iter()
            .flat_map(|&(i, v)| (0..levels).map(move |p| vec![cell(input_row + i, p), (one, -v)]));
        linear_forms.splice(known..known, uniform.chain(wires).collect::<Vec<_>>());
        let mut linear: Vec<(Form, Vec<Run>)> = linear_forms.into_iter().map(|f| (f, vec![])).collect();
        let first = linear.len() - ranged;
        for ((_, runs), shared) in linear[first..].iter_mut().zip(shared_runs) {
            runs.extend(shared.into_iter().map(|(_, run)| run));
        }
        // Linear row 16 t + k of the last ones is slot k's row t; its runs start in row 16 r + k, or in a shared row.
        for (t, row) in slot_rows.iter().enumerate() {
            for k in 0..SLOTS {
                let runs = t.checked_sub(slot_rest).map_or(vec![], |g| {
                    let place = |(relative, run): &(bool, Run)| {
                        let (r, p) = (run.start / BLOCKS, run.start % BLOCKS);
                        let start = if *relative { (SLOTS * r + k) * BLOCKS + p } else { run.start };
                        Run { start, ..run.clone() }
                    };
                    slot_runs[g].iter().map(place).collect()
                });
                linear.push((copy(row, k), runs));
            }
        }
        assert!(r.0.is_empty(), "table length");
        assert_eq!(input_row + 4 + 1 + PAD_ROWS, rows, "rows");
        assert_eq!(linear.len(), linear_rows, "linear rows");
        // With slots, range checks are spread out, and digits in none of them are free.
        let free_digits = (slots != 0).then(|| {
            let mut used = vec![false; digit_rows * BLOCKS];
            for run in linear.iter().flat_map(|(_, runs)| runs).filter(|run| run.base == 4) {
                used[run.start..run.start + (1 << run.log)].iter_mut().for_each(|u| *u = true);
            }
            (0..digit_rows * BLOCKS).filter(|&j| !used[j]).collect()
        });
        assert_eq!(linear[0].0, vec![(one, F::ONE)], "the first row fixes the constant cell");

        let public: Vec<u32> = array(&j["inputs"]).iter().map(|x| number(x) as u32).collect();
        assert_eq!(public.len(), inputs);
        let steps = array(&j["steps"])
            .iter()
            .map(|s| {
                let words = |v: &Value| array(v).iter().map(|x| number(x) as u32).collect();
                match s[0].as_str().expect("step") {
                    "one" => Step::One(number(&s[1])),
                    "witness" => Step::Witness(number(&s[1]), number(&s[2]) as u32),
                    "linear" => Step::Linear(number(&s[1]), form(&s[2])),
                    "product" => Step::Product(number(&s[1]), form(&s[2]), form(&s[3])),
                    "equals" => Step::Equals(number(&s[1]), form(&s[2]), F::from(number(&s[3]) as u64)),
                    "random" => Step::Random(number(&s[1])),
                    "digits" => {
                        let runs = array(&s[2]).iter().map(|r| (number(&r[0]), number(&r[1]))).collect();
                        Step::Digits(form(&s[1]), runs)
                    }
                    "permutation" => {
                        Step::Permutation(number(&s[1]), array(&s[2]).iter().map(form).collect(), words(&s[3]))
                    }
                    "level" => {
                        let pair = [&s[2], &s[3]].map(|x| number(x) as u32);
                        Step::Level(number(&s[1]), pair, words(&s[4]))
                    }
                    x => panic!("unknown step {x}"),
                }
            })
            .collect();
        Self {
            n,
            rounds: (masks - 1) / 5,
            digest: digest.finalize().into(),
            digit_rows,
            log_digit_rows: log_digit_rows as u32,
            log_products: log_products as u32,
            sbox_row,
            input_row,
            round_constants,
            diagonal: diag.try_into().expect("four entries"),
            products,
            linear,
            mask: (mask0..mask0 + masks).map(|c| index(n, c / BLOCKS, c % BLOCKS)).collect(),
            public,
            steps,
            levels,
            node_constants,
            permutations: number(&j["permutations"]),
            digits: number(&j["digits"]),
            free_digits,
        }
    }

    pub fn at(&self, row: usize, block: usize) -> usize {
        index(self.n, row, block)
    }

    pub fn digit(&self, j: usize) -> usize {
        self.at(j / BLOCKS, j % BLOCKS)
    }

    /// The first S-box output, the digit and the product cell that no real value depends on.
    pub fn filler(&self) -> [usize; 3] {
        let product = self.products.last().expect("products")[2][0].0;
        let digit = self.free_digits.as_ref().map_or(self.digit_rows * BLOCKS, |free| free[free.len() - 1] + 1) - 1;
        [self.at(self.sbox_row, BLOCKS - 1), self.digit(digit), product]
    }

    pub fn public_inputs(&self, witness: &HashMap<u32, F>) -> Vec<F> {
        self.public.iter().map(|w| witness[w]).collect()
    }

    /// Run the permutation, asking `sbox(k, x)` for the output of S-box k on input x. Everything between
    /// S-boxes is linear; without the round constants the whole walk is.
    pub fn walk(&self, mut s: [F; 4], constants: bool, mut sbox: impl FnMut(usize, F) -> F) -> [F; 4] {
        external(&mut s);
        let mut k = 0;
        for round in 0..64 {
            let full = !(4..60).contains(&round);
            for x in s.iter_mut().take(if full { 4 } else { 1 }) {
                if constants {
                    *x += self.round_constants[k];
                }
                *x = sbox(k, *x);
                k += 1;
            }
            if full {
                external(&mut s);
            } else {
                let sum: F = s.iter().sum();
                for (x, d) in s.iter_mut().zip(&self.diagonal) {
                    *x = sum + *x * d;
                }
            }
        }
        s
    }

    /// Fill block `p` with a permutation of `input`.
    pub fn permute(&self, w: &mut [F], p: usize, input: [F; 4]) -> [F; 4] {
        for (i, x) in input.iter().enumerate() {
            w[self.at(self.input_row + i, p)] = *x;
        }
        self.walk(input, true, |k, x| {
            let y = x.square().square() * x;
            w[self.at(self.sbox_row + k, p)] = y;
            y
        })
    }

    /// The witness vector. Cells the circuit doesn't need are random but valid, as the zero-knowledge argument
    /// requires, so `rng` has to be as good as one used for keys.
    pub fn fill(&self, witness: &HashMap<u32, F>, rng: &mut impl RngCore) -> Result<Vec<F>, String> {
        let mut w = vec![F::ZERO; 1 << self.n];
        let get = |i: &u32| witness.get(i).copied().ok_or(format!("witness {i} is missing"));
        let same = |p: usize, outputs: &[u32], got: [F; 4]| {
            for (i, x) in outputs.iter().zip(got) {
                if get(i)? != x {
                    return Err(format!("permutation {p} differs from the circuit's"));
                }
            }
            Ok(())
        };
        for step in &self.steps {
            match step {
                Step::One(c) => w[*c] = F::ONE,
                Step::Witness(c, i) => w[*c] = get(i)?,
                Step::Linear(c, f) => w[*c] = eval(f, &w),
                Step::Product(c, a, b) => w[*c] = eval(a, &w) * eval(b, &w),
                Step::Equals(c, f, j) => w[*c] = F::from(eval(f, &w) == *j),
                Step::Random(c) => w[*c] = rng.gen(),
                Step::Digits(f, runs) => {
                    let value = eval(f, &w).into_bigint();
                    let mut at = 0;
                    for j in runs.iter().flat_map(|&(start, len)| start..start + len) {
                        w[self.digit(j)] = F::from(u64::from(value.get_bit(at)) + 2 * u64::from(value.get_bit(at + 1)));
                        at += 2;
                    }
                    if value.num_bits() as usize > at {
                        return Err(format!("a value does not fit in {at} bits"));
                    }
                }
                Step::Permutation(p, inputs, outputs) => {
                    let input = std::array::from_fn(|i| eval(&inputs[i], &w));
                    let output = self.permute(&mut w, *p, input);
                    same(*p, outputs, output)?;
                }
                Step::Level(p, [left, right], outputs) => {
                    let [first, last] = self.node_constants;
                    let output = self.permute(&mut w, *p, [first, get(left)?, get(right)?, last]);
                    same(*p, outputs, output)?;
                }
            }
        }
        match &self.free_digits {
            None => {
                (self.digits..self.digit_rows * BLOCKS).for_each(|j| w[self.digit(j)] = F::from(rng.next_u32() & 3))
            }
            Some(free) => free.iter().for_each(|&j| w[self.digit(j)] = F::from(rng.next_u32() & 3)),
        }
        for p in self.permutations..BLOCKS {
            let input = std::array::from_fn(|_| rng.gen());
            self.permute(&mut w, p, input);
        }
        let rows = 1 << (self.n - 7);
        for (s, p) in (rows - PAD_ROWS..rows).flat_map(|s| (0..BLOCKS).map(move |p| (s, p))) {
            w[self.at(s, p)] = rng.gen();
        }
        Ok(w)
    }

    /// Checks every constraint directly and names the families that fail.
    pub fn violations(&self, w: &[F], inputs: &[F]) -> Vec<&'static str> {
        let mut sboxes = true;
        for p in 0..BLOCKS {
            self.walk(std::array::from_fn(|i| w[self.at(self.input_row + i, p)]), true, |k, x| {
                let y = w[self.at(self.sbox_row + k, p)];
                sboxes &= x.square().square() * x == y;
                y
            });
        }
        let digits = (0..self.digit_rows * BLOCKS).all(|j| w[self.digit(j)].into_bigint() <= 3u64.into());
        let products = self.products.iter().all(|[a, b, c]| eval(a, w) * eval(b, w) == eval(c, w));
        let values = [F::ONE].into_iter().chain(inputs.iter().copied());
        let linear = self.linear.iter().zip(values.chain(std::iter::repeat(F::ZERO))).all(|((f, runs), value)| {
            let run = |r: &Run| {
                let all = (0..1 << r.log).rev();
                r.weight * all.fold(F::ZERO, |acc, j| acc * F::from(r.base) + w[self.digit(r.start + j)])
            };
            eval(f, w) + runs.iter().map(run).sum::<F>() == value
        });
        [(sboxes, "S-box"), (digits, "digit"), (products, "product"), (linear, "linear")]
            .iter()
            .filter(|(ok, _)| !ok)
            .map(|(_, name)| *name)
            .collect()
    }
}

/// Index bits, most significant first: the block's top 3 (the Merkle column), the row, the block's low 4.
fn index(n: usize, row: usize, block: usize) -> usize {
    (block >> 4) << (n - 3) | row << 4 | (block & 15)
}

pub fn eval(f: &Form, w: &[F]) -> F {
    f.iter().map(|&(c, v)| v * w[c]).sum()
}

/// Poseidon2's external matrix for width 4.
fn external(s: &mut [F; 4]) {
    let [a, b, c, d] = *s;
    let (t0, t1) = (a + b, c + d);
    let (t2, t3) = (b.double() + t1, d.double() + t0);
    let (t4, t5) = (t1.double().double() + t3, t0.double().double() + t2);
    *s = [t3 + t5, t5, t2 + t4, t4];
}

/// The witness map `nargo execute` and noir_js write: gzip, then one function's map in MessagePack.
pub fn parse_witness(gz: &[u8]) -> HashMap<u32, F> {
    let mut bytes = Vec::new();
    flate2::read::GzDecoder::new(gz).read_to_end(&mut bytes).expect("gzip");
    assert_eq!(bytes[..6], [0x03, 0x91, 0x91, 0x92, 0x00, 0xde], "unexpected witness format");
    let mut r = Reader(&bytes[6..]);
    let map = (0..r.uint(2))
        .map(|_| {
            let key = match r.uint(1) {
                0xcc => r.uint(1),
                0xcd => r.uint(2),
                0xce => r.uint(4),
                small => small,
            };
            assert_eq!(r.uint(2), 0xc420, "32 bytes per value");
            (key as u32, r.element())
        })
        .collect();
    assert!(r.0.is_empty(), "witness length");
    map
}
