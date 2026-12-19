# Design: a constraint system for hash-based Shorproof proofs (2026-12-19)

[WHIR.md](WHIR.md) measured the commitment half of a hash-based proof. This is a design for the other half: how a circuit's rules become something WHIR can prove, with zero-knowledge, and what the verifier pays for it.

**Status: a design, checked by an executable model. There is no prover and no complete verifier yet.**
- **Measured:** WHIR proof sizes, WHIR verification gas, and the gas to evaluate each circuit's fixed part.
- **Checked by the model** on all four circuits with real witnesses: every constraint holds, and the argument's algebra is right.
- **Not done:** Fiat–Shamir for the constraint part, a security review, and a review of the zero-knowledge argument by a cryptographer.

## Short answer

- **Our circuits are much smaller than we assumed.** WHIR.md took UltraHonk's shape, about 2^17 values. Laid out directly, joinsplit, swap and order each fit in **2^14 values** and batch in 2^15.
- **The earlier figures left out zero-knowledge.** Every size, gas and proving figure in WHIR.md is for WHIR without hiding, which Shorproof can't use. The reference's zero-knowledge mode roughly doubles the proof: 175 KB instead of 88 KB at the shape WHIR.md recommended.
- **At 2^14, hiding can be cheap.** Committing a random twin next to the witness, and opening a random combination of the two, gives a **72.0 KB** proof at 128 bits with rate 1/64. That includes the constraint argument.
- **So one transaction is enough.** 72.0 KB is under the ~94 KB limit, which replaces the two-transaction plan.
- **No commitment to the circuit.** The verifier evaluates the circuit's fixed part itself, which removes the roughly 31 KB selector opening. It costs **1.21M gas** for joinsplit, unoptimised.
- **Total cost is about today's.** A private transfer comes to about 4.7M gas, against 4.64M now. Execution, not proof size, sets that price, so a faster verifier would lower it.
- **Batch isn't solved.** Its fixed part costs 5.3M gas, about 9.4M in total, against 4.87M today.

## What the circuits contain

Noir compiles all four circuits to four kinds of operation: Poseidon2 permutations, equations with products, range checks, and small array lookups.

| | Joinsplit | Swap | Order | Batch |
|---|---|---|---|---|
| Permutations, as compiled today | 154 | 163 | 166 | 96 |
| Permutations with the Merkle change | **90** | **99** | **102** | 96 |
| Range-check digits (base 4) | 448 | 1,744 | 2,192 | 16,448 |
| Other cells | 369 | 477 | 489 | 1,560 |
| Product rows | 209 | 290 | 295 | 1,507 |
| Linear rows | 456 | 557 | 580 | 921 |
| Vector size | 2^14 | 2^14 | 2^14 | 2^15 |

**The Merkle change.** `compute_root` hashes both branches of an `if` at every level, so half of the Merkle hashing is wasted. Choosing the two inputs first and hashing once removes 64 permutations from three of the circuits. The patch is in `rust/whir-spike/constraints/merkle.patch`, and all 75 circuit tests pass with it. It isn't applied to `circuits/`: it would change the verification keys of the testnet pools, and UltraHonk gains nothing, because 9,772 gates round up to the same 2^14 as 14,446.

## Layout

The witness is one vector of 2^14 field elements, seen as 128 blocks of 128 cells. Cell (s, p) is row s of block p.

| Rows | Cells | Use |
|---|---|---|
| 0–23 | 3,072 | base-4 digits for range checks |
| 24–31, 124 | 1,152 | everything else: inputs, products, sumcheck masks |
| 32–119 | 11,264 | the 88 S-box outputs of each block's permutation |
| 120–123 | 512 | each permutation's input state |
| 125–127 | 384 | random padding |

Only S-box outputs are stored, because everything else in Poseidon2 is linear: 8 full rounds of 4 plus 56 partial rounds make 88. Unused blocks, digits and a few product rows are filled with random valid values, which the zero-knowledge argument needs. Batch has the same structure with 256 rows.

## The argument

1. **Commit** to the witness W and a uniformly random vector R of the same length, as neighbouring columns of one Merkle tree.
2. **Constraint sumcheck,** 14 rounds (15 for batch). One random combination of three families, each zero on every row:
   - S-boxes: `out = in^5`, where `in` is a fixed linear map of the block's cells;
   - digits: `d(d−1)(d−2)(d−3) = 0`;
   - products: `A·B = C`, where A, B and C are short linear forms.
3. **Reduce to one linear claim.** The sumcheck ends with six values, each a linear form of W. Those, the linear rows and the mask combine into a single claim ⟨φ, W⟩ = σ.
4. **Open.** The prover sends ⟨φ, R⟩. The verifier draws μ, and WHIR proves ⟨φ, W + μR⟩ = σ + μ⟨φ, R⟩.
5. **Final check.** WHIR leaves the verifier to evaluate φ at one random point. The contract computes that from the circuit's table.

Steps 2–4 send 78 field elements, 2,496 bytes (batch: 83, 2,656 bytes). Public inputs enter as linear rows.

**Why no commitment to the circuit is needed.** The S-box family is the same in all 128 blocks, so its part of φ costs one pass over Poseidon2's linear layers however many permutations there are. A run of digits has a closed form. Only the wiring is irregular: 2,214 table entries for joinsplit. UltraHonk-style selectors are 2^18 values with no such structure, which is why they have to be committed.

## Zero-knowledge

The reference's mode hides each round with its own mask. The masks get a commitment of their own, and the final opening sends about 1,000 extra field elements and opens two more Merkle trees. It also takes no credit for grinding, so it needs more queries. That overhead hardly depends on the witness size, so it weighs heavily on a small proof.

| 2^14 values, 128 bits | Rate 1/32 | Rate 1/64 |
|---|---|---|
| WHIR without hiding | 66.2 KB | 61.3 KB |
| Reference zero-knowledge mode | 139.8 KB | 132.0 KB |
| **Random twin** | **75.3 KB** | **69.5 KB** |

These are the openings alone; the constraint argument adds 2.5 KB.

The twin works because W + μR is uniformly random whatever W is, so everything WHIR does after step 4 says nothing about W. What's left to hide:
- **Opened rows of W.** Each of the 8 Merkle columns ends in 48 random cells at consecutive positions, more than the 37–45 queries. That makes the opened values uniformly random.
- **Sumcheck messages.** They are masked by a random polynomial whose 71 coefficients sit in W.
- **The six final values.** The randomly filled blocks, digits and product rows are there to make them close to uniform.

**This is an argument, not a proof.** The last point and the use of grinding together with the twin need a cryptographer before anything relies on them.

## Measured cost

All at 128 bits with a 20-bit grinding cap. The security level is the same as in WHIR.md: 128 classical bits, roughly half that against a quantum attacker.

| | Proof | WHIR verification | Fixed part of the circuit |
|---|---|---|---|
| Joinsplit, rate 1/64 | 72.0 KB | 1.13M | **1.21M** |
| Swap, rate 1/64 | 72.0 KB | 1.13M | 1.64M |
| Order, rate 1/64 | 72.0 KB | 1.13M | 1.69M |
| Batch, rate 1/64 | 83.3 KB | 1.26M | 5.31M |
| Joinsplit, rate 1/32 | 77.8 KB | 1.23M | 1.21M |

How these were measured:
- **Proof size:** the reference prover on a vector twice as long whose first fold is one larger, which has the same layout as a witness with its twin, plus the argument's messages.
- **WHIR verification:** the spike verifier on those proofs, in forge.
- **Fixed part:** `contracts/src/spikes/WhirConstraintForms.sol`, which gives the same values as the model on all four circuits.

**A whole private transfer,** rate 1/64:

| Part | Gas | |
|---|---|---|
| Base fee and calldata | 1.18M | measured, plus the argument's 2.5 KB |
| WHIR verification | 1.13M | measured |
| Fixed part of the circuit | 1.21M | measured, unoptimised |
| Sumcheck rounds and transcript | ~0.05M | estimated |
| The pool's own work | ~1.15M | today's 4.64M minus the 3.49M verifier |
| **Total** | **~4.7M** | today: 4.64M |

The calldata floor for this proof is about 2.9M, so it no longer sets the price. On the same basis swap comes to about 5.4M (4.87M today), order to 5.1M (4.57M) and batch to 9.4M (4.87M).

**Where to save gas.** 55% of joinsplit's table entries describe 64 identical Merkle levels. Treating them as one uniform rule, like the S-boxes, should remove about half of the fixed part's cost (estimated), which would bring a transfer to about 4.1M. Batch repeats a few patterns many times and needs the same treatment before it's usable.

**Proving time.** One native thread takes 0.75 s for a 2^15 vector at rate 1/64, against 1.8 s for WHIR.md's recommended shape. That covers the commitment and opening only. In the browser, earlier runs were about twice as slow as native on one thread. Not measured at this size.

## What the model checks

`rust/whir-spike/constraints/model.py` reads the compiled circuits and their witnesses, then:
- **Holds.** Every constraint is satisfied by the real witness of each circuit.
- **Catches changes.** Every cell outside the permutations, digits and masks was changed one at a time, plus 300 others per circuit. Where the constraints accept a change, so does the original circuit: unused inverse hints, for example. There were no exceptions.
- **The argument is complete.** An honest prover is accepted, and a prover with a changed cell is rejected.
- **The verifier's shortcut is right.** Its evaluation of φ equals the full 2^14-term (batch: 2^15) definition.

It uses random challenges instead of a transcript and evaluates the opening directly instead of running WHIR.

## Alternatives

| Option | Why not |
|---|---|
| HyperPlonk-style, on UltraHonk's columns (WHIR.md's recommendation) | 2^17 values and a committed circuit: about 126 KB before zero-knowledge |
| Reference zero-knowledge mode | At least 132 KB for the opening at 2^14 and rate 1/64, against 69.5 KB |
| Spartan over R1CS | The matrices need a commitment, or a verifier linear in their size |
| GKR for Poseidon2 | Commits less, but needs a sumcheck for each of 64 rounds, roughly 70 KB of messages (estimated) |
| Small-field AIR | New field, so new note commitments and new circuits |

## Open questions

1. **Zero-knowledge.** The two points above, for a cryptographer.
2. **Soundness write-up.** The constraint argument's own error is far below 2^-128 in a 254-bit field, but the combination with WHIR's list decoding has to be written out.
3. **Uniform rules for repeated structure:** Merkle levels, and batch.
4. **Trusting the translation.** The model converts ACIR itself. A production version needs an independent check that the table matches the circuit, because an error there breaks soundness silently.

## Next steps

1. **Native prover** for joinsplit: this argument over the WHIR reference with a keccak transcript, with proofs that a complete Solidity verifier checks.
2. **Uniform Merkle rows,** then batch.
3. **Browser and phone proving** of complete proofs.
4. **Cryptographer's review** of the zero-knowledge argument, alongside the review already planned for v1.
5. **Testnet** in a spike pool.

## Reproduce

```bash
rust/whir-spike/constraints/run.sh        # circuits -> model checks -> contracts/test/fixtures/whir-constraints/
rust/whir-spike/sol-fixtures/run.sh       # the twin14 and twin15 proofs, with the earlier fixtures
cd contracts && forge test --match-contract "WhirConstraintFormsTest|WhirSpikeVerifierTest" -vv
```

The reference's zero-knowledge mode, with the binary from WHIR.md (its fold sizes were swept, and the tables show the smallest proof):

```bash
./target/release/main -f Field256 --hash Keccak -d 14 -l 128 -p 20 -r 6 -i 3 -k 3 --schedule stepping --reps 3 --zk
```
