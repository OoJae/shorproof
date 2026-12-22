# Hash-based proofs of the Shorproof circuits (2026-12-22)

[WHIR.md](WHIR.md) measured the commitment half of a hash-based proof. This page covers the other half: how a circuit's rules become something WHIR can prove, with zero-knowledge, and what a complete proof costs.

**Status: working in a spike. A prover, native or in a browser, makes complete proofs of all four circuits, and a Solidity verifier checks them.**
- **Measured:** proof sizes, verification gas in forge and (for the previous versions of joinsplit and batch) on testnet, proving time on a laptop (natively and in Chrome) and on an iPhone, and a whole private transfer through the real `Pool` contract in a local test.
- **Checked:** every honest proof is accepted, and 29 kinds of dishonest proof are rejected (see "What has been checked").
- **Not done:** a pool that uses these proofs on testnet, a wallet that makes them, an audit, and a cryptographer's review of the zero-knowledge argument. The verifier must not guard a real pool before those.

## Short answer

- **A complete 128-bit proof of a private transfer is about 72 KB,** so it fits in one transaction (the limit is about 94 KB). It uses no elliptic curves, only keccak.
- **A transfer should cost about 28% less gas than today.** Through the real pool it takes **3.33M gas** in forge. Real transfers on testnet use 4.64M. Verifying the proof alone took 2.92M on testnet, against 3.64M for today's UltraHonk proof. That price is set by the proof's size, which the latest changes left alone.
- **Proving a transfer in the browser takes about 0.4 s on a 10-core laptop,** and 1.6 s on one thread, with 168–189 MB of memory. Today's UltraHonk proof takes about 0.3 s and 0.8 s there. On an iPhone 17 Pro Max it takes **0.9 s** on four threads.
- **Our circuits are much smaller than we assumed.** WHIR.md took UltraHonk's shape, about 2^17 values. Laid out directly, joinsplit, swap and order each fit in **2^14 values** and batch in 2^15.
- **Hiding can be cheap at that size.** Committing a random twin next to the witness costs about 8 KB. The reference's own zero-knowledge mode would cost 71 KB. (WHIR.md's figures left zero-knowledge out.)
- **No commitment to the circuit.** The verifier evaluates the circuit's fixed part itself, for 0.22M gas, which removes a roughly 31 KB opening.
- **Batch is no longer the outlier.** Its 16 orders have the same constraints, so the verifier evaluates them once for all 16. A transaction that only verifies a batch costs **3.35M gas**, on testnet as in forge, against 6.04M before and 2.92M for a joinsplit. A whole batch would come to about 4.3M, against today's 4.87M, but that is an estimate.
- **WHIR's own checks are a quarter cheaper.** Hashing the Merkle trees in the EVM's byte order, computing tables once at deployment, and tighter loops cut them from 1.13M to 0.82M gas on a joinsplit. The proof's size and WHIR's parameters are unchanged. This version isn't on testnet.

## What the circuits contain

Noir compiles all four circuits to four kinds of operation: Poseidon2 permutations, equations with products, range checks, and small array lookups.

| | Joinsplit | Swap | Order | Batch |
|---|---|---|---|---|
| Permutations, as compiled today | 154 | 163 | 166 | 96 |
| Permutations with the Merkle change | **90** | **99** | **102** | 96 |
| Range-check digits (base 4) | 448 | 1,744 | 2,192 | 15,488 |
| Other cells | 189 | 280 | 289 | 1,035 |
| Product rows | 149 | 230 | 235 | 935 |
| Linear rows | 257 | 341 | 361 | 788 |
| Vector size | 2^14 | 2^14 | 2^14 | 2^15 |

Batch's column is with the batch change below. Without it, batch has 1,569 other cells, 1,511 product rows and 842 linear rows, and its digits take 16,448 places with the gaps that align them.

**The Merkle change.** `compute_root` hashes both branches of an `if` at every level, so half of the Merkle hashing is wasted. Choosing the two inputs first and hashing once removes 64 permutations from three of the circuits. The patch is in `rust/whir-spike/constraints/merkle.patch`, and all 75 circuit tests pass with it. It isn't applied to `circuits/`: it would change the verification keys of the testnet pools, and UltraHonk gains nothing, because 9,772 gates round up to the same 2^14 as 14,446.

**One rule for every Merkle level.** Joinsplit, swap and order each check two Merkle paths of 32 levels, and all 64 levels do the same thing. Noir compiles a level to four equations with two products and two extra values, then the hash. With the level's index bit `b`, they say the same as two products:

- `b · (left + right − 2·node) = left − node`
- `b · (b − 1) = 0`

The first makes `left` the node when b is 0, and `right` the node when b is 1. The other input can be anything, which is what a sibling is. Level p's hash goes in block p, its products in rows p and 64 + p, and its bit in cell p of row 24. The rule then no longer depends on p, so the verifier evaluates all 64 levels at once instead of reading each one from a table.

**The batch change.** Batch loops over its 16 orders, and each order added its amounts to running totals, which tied every order's constraints to the previous order's. `rust/whir-spike/constraints/batch.patch` keeps what each order adds and sums the totals after the loop. That means the same thing, and all 75 circuit tests pass with both patches. Like the Merkle change, it isn't applied to `circuits/`, because it would change batch's verification key on testnet.

**One copy of the constraints for 16 orders.** After the change, the 16 orders compile to the same constraints on different cells. The model finds that repetition and gives order k a slot:
- blocks 16q + k for its 6 permutations;
- digit rows 16r + k, and row 144 + k for its other cells;
- product rows and linear rows numbered 16t + k.

The table then lists slot 0's rows once, with each cell marked as shared, in the slot's blocks, or in the slot's rows. Summed over the 16 slots, the weight of such a cell is a product over the four bits of k, so the verifier evaluates all 16 slots for about the price of one. Batch's table shrank from 32 KB to 5.5 KB.

## Layout

The witness is one vector of 2^14 field elements, seen as 128 blocks of 128 cells. Cell (s, p) is row s of block p.

| Rows | Cells | Use |
|---|---|---|
| 0–23 | 3,072 | base-4 digits for range checks |
| 24–31, 124 | 1,152 | everything else: the Merkle paths' bits, inputs, products, sumcheck masks, and one cell fixed to 1 |
| 32–119 | 11,264 | the 88 S-box outputs of each block's permutation |
| 120–123 | 512 | each permutation's input state |
| 125–127 | 384 | random padding |

Only S-box outputs are stored, because everything else in Poseidon2 is linear: 8 full rounds of 4 plus 56 partial rounds make 88. Unused blocks, digits and a few product rows are filled with random valid values, which the zero-knowledge argument needs. Batch has the same structure with 256 rows: digits in rows 0–135, of which the slots have rows 0–127, and the slots' other cells in rows 144–159.

## The argument

1. **Commit** to the witness W and a uniformly random vector R of the same length, as neighbouring columns of one Merkle tree.
2. **Constraint sumcheck,** 14 rounds (15 for batch). One random combination of three families, each zero on every row:
   - S-boxes: `out = in^5`, where `in` is a fixed linear map of the block's cells;
   - digits: `d(d−1)(d−2)(d−3) = 0`;
   - products: `A·B = C`, where A, B and C are short linear forms.
3. **Reduce to one linear claim.** The sumcheck ends with six values, each a linear form of W. Those, the linear rows and the mask combine into a single claim ⟨φ, W⟩ = σ.
4. **Open.** The prover sends σ′ = ⟨φ, R⟩, and WHIR proves both claims. Its first folding challenge r turns W into (1−r)W + rR, so everything it does after that is about a vector that R randomises.
5. **Final check.** WHIR leaves the verifier to evaluate φ at one random point. The contract computes that from the circuit's table.

Steps 2–4 send 78 field elements, 2,496 bytes (batch: 83, 2,656 bytes).

In transcript order, with every message absorbed before the challenge that follows it:

| Prover sends | Verifier draws |
|---|---|
| the statement (circuit digest, public inputs) and the Merkle root | τ (one per round), λ |
| G, the mask's sum | η |
| each round: coefficients 1 to 5 of a degree-5 polynomial | the next coordinate |
| the six values | γ, β |
| σ′ | x, which batches WHIR's two claims |
| the WHIR opening | WHIR's own challenges |

Three details that matter for the contract:
- **Public inputs are rows with a known value,** right after the row that fixes one cell to 1. The contract refuses inputs at or above the field's modulus. Otherwise a nullifier would have a second spelling, and a note could be spent twice.
- **Every constant multiplies the cell fixed to 1.** σ then doesn't depend on the circuit's table, so the contract can work it out before WHIR starts and read the table only once.
- **The mask's value is never sent.** The contract works out the value that makes the sumcheck's last equation true and asks WHIR for that.

**Why no commitment to the circuit is needed.** The S-box family is the same in all 128 blocks, so its part of φ costs one pass over Poseidon2's linear layers however many permutations there are. A run of digits has a closed form, and so do the Merkle levels and the rows that connect the other permutations' inputs. Only the remaining wiring is irregular: 180 table entries for joinsplit, where the first version had 2,203, and 440 for batch, whose 16 orders are listed once. UltraHonk-style selectors are 2^18 values with no such structure, which is why they have to be committed.

**Soundness.** The constraint argument adds almost nothing to WHIR's error. A prover can be bound to at most 2^9.3 candidate witnesses (the reference's list bound for the first code at rate 1/64), and the argument's polynomials have total degree about 550. Over a 254-bit field that's an error of about 2^-235. The 128 bits are WHIR's. This count is ours and hasn't been reviewed.

## Zero-knowledge

The reference's mode hides each round with its own mask. The masks get a commitment of their own, and the final opening sends about 1,000 extra field elements and opens two more Merkle trees. It also takes no credit for grinding, so it needs more queries. That overhead hardly depends on the witness size, so it weighs heavily on a small proof.

| 2^14 values, 128 bits | Rate 1/32 | Rate 1/64 |
|---|---|---|
| WHIR without hiding | 66.2 KB | 61.3 KB |
| Reference zero-knowledge mode | 139.8 KB | 132.0 KB |
| **Random twin** | **75.3 KB** | **69.5 KB** |

These are the openings alone; the constraint argument adds 2.5 KB.

The twin works because (1−r)W + rR is uniformly random whatever W is, so everything WHIR does after step 4 says nothing about W. What's left to hide:
- **Opened rows of W.** Each of the 8 Merkle columns ends in 48 random cells at consecutive positions, more than the 37–45 queries. That makes the opened values uniformly random. The prover refuses parameters with more queries than that.
- **Sumcheck messages.** They are masked by a random polynomial whose 71 coefficients sit in W.
- **The six final values.** The randomly filled blocks, digits and product rows are there to make them close to uniform.

**This is an argument, not a proof.** The last point and the use of grinding together with the twin need a cryptographer before anything relies on them.

## Measured cost

All at 128 bits, rate 1/64, with a 20-bit grinding cap. The security level is the same as in WHIR.md: 128 classical bits, roughly half that against a quantum attacker.

**Complete proofs,** made by `rust/whir-spike/prover` and checked by `contracts/src/spikes/WhirCircuitVerifier.sol` in forge:

| | Proof | Verifier execution | Transaction that only verifies |
|---|---|---|---|
| Joinsplit | 72.2 KB | 1.16M | **2.91M** |
| Joinsplit, another transfer | 72.3 KB | 1.16M | 2.91M |
| Swap | 72.7 KB | 1.35M | 2.94M |
| Order | 72.0 KB | 1.37M | 2.91M |
| Batch | 84.2 KB | 1.48M | 3.40M |

- All five transactions pay the calldata floor, the minimum price for their size. Without the floor, joinsplit would cost 2.33M and batch 2.85M. A whole transfer does enough other work to be above the floor, so there execution still sets the price.
- Proof size varies with which rows are opened. Over 50 joinsplit proofs it ran from 71.0 to 72.7 KB, with a median of 71.9 KB. These fixtures are new proofs, because the Merkle hash changed: batch's opened rows happen to share fewer siblings than before, so its proof grew from 82.9 KB to 84.2 KB and its floor from 3.35M to 3.40M.
- Of joinsplit's 1.16M, WHIR takes 0.82M, the circuit's fixed part 0.22M, and the rest of the argument about 0.12M.
- Batch's slots added about 650 gas to the other circuits' verification, mostly from how the compiler lays out the code once the slots' code is there. Their charges are unchanged, because they pay the floor.
- Today's UltraHonk verifier used 3.64M in the same kind of transaction on testnet ([PHASE0.md](PHASE0.md)).

**What changed the price.** The first version read every Merkle level and every permutation input from the circuit's table. Giving them closed forms, building some of the verifier's lookup tables more cheaply, and evaluating batch's 16 orders together cut the fixed part:

| Fixed part | First version | Now |
|---|---|---|
| Joinsplit | 1.20M | **0.22M** |
| Swap | 1.60M | 0.40M |
| Order | 1.65M | 0.42M |
| Batch | 5.11M | 0.40M |

Joinsplit's table also shrank from 37 KB to 4 KB.

Batch went from 3.23M to 0.40M with the slots alone.

**Cheaper WHIR.** Checking WHIR's openings took 1.13M of joinsplit's 1.46M. Seven changes to the verifier cut that to 0.82M, without changing the proof's size or WHIR's parameters. Measured one after another, on joinsplit:

| Change | Gas saved |
|---|---|
| Hash the Merkle trees in the EVM's byte order | 172k |
| Compute the query points' tables when the verifier is deployed | 35k |
| Read opened rows four elements at a time | 33k |
| Keep each Merkle node's position next to its hash | 21k |
| Add up the query terms two points at a time | 20k |
| Sort the queries by sending each to the slot its row picks | 11k |
| Check the final polynomial two points at a time | 9k |

- **The byte order.** The reference writes a field element as 32 little-endian bytes, and the EVM reads words big-endian, so the verifier reversed every element it opened, at about 130 gas each. The Merkle trees and the grinding now use EvmKeccak, a hash engine `rust/whir-spike/sol-fixtures` registers with the reference. It is keccak256 with every 32-byte word of its input reversed, and its digest reversed. Holding digests reversed, the verifier sees a leaf as keccak256 of its row as the EVM reads it, and a node as keccak256 of its two children, so nothing it opens needs reversing. The hints are the reference's with every word reversed.
- **EvmKeccak binds as keccak256 does,** since it is keccak256 of an encoding that can be undone. It is still a change to the hash, so it belongs in the review. The reference verifier checks every proof before it's written, with EvmKeccak registered.
- **Merkle paths are now the largest part,** 0.34M of WHIR's 0.82M: about 270 gas per hash, of which keccak256 itself is 42. That loop is close to as cheap as this kind of code gets.
- **Deploying costs more.** The tables are kept as a second contract's code, about 10 KB, so a joinsplit verifier now takes 8.9M gas to deploy in forge, against 5.77M on testnet before. The verifier's own code is 23,523 bytes, under the 24,576-byte limit Ethereum sets.

**On testnet** (chain 46630), every proof was charged exactly what forge predicted. These are the versions before the cheaper WHIR: the current verifier uses EvmKeccak, so its proofs differ, and it hasn't been deployed. The joinsplit proofs were sent on 2026-12-19 and the batch proof on 2026-12-22:

| | Testnet gas | Forge | First version, testnet |
|---|---|---|---|
| Joinsplit | [2,921,530](https://explorer.testnet.chain.robinhood.com/tx/0x088b6ded895d35abd10d5161b4b77263fda1782aa857529761f66885a6eed072) | 2,921,530 | [3,630,794](https://explorer.testnet.chain.robinhood.com/tx/0xcf57be1ecdcc80563ecbbea50d76ea8731e76a7a4198d58ef1dc60fe06263027) |
| Joinsplit, another transfer | [2,887,480](https://explorer.testnet.chain.robinhood.com/tx/0xc4a388e4db8a27494bfb694dc0d51d49b5d11e5cd6a12d5fc1d41cdfa777adf8) | 2,887,480 | [3,611,716](https://explorer.testnet.chain.robinhood.com/tx/0x8b2269b4e970071be4510dc9528cc6bcf9c9f73d04e15e522489bd4947cd4cea) |
| Batch | [3,352,000](https://explorer.testnet.chain.robinhood.com/tx/0x576194c1ace7fd650c5edc785aa94bd96920134ce0ebb2fc225378b9b801032b) | 3,352,000 | not sent |

- **The execution matches too.** Those charges are the calldata floor, which says nothing about execution. Simulated calls to the live contracts used 1,455,765 and 1,449,924 gas for the joinsplit proofs and 1,800,447 for batch, about 120 more than in forge each time.
- **Altered copies fail.** Simulated calls rejected a copy of each proof with one bit changed.
- **Each circuit has its own verifier,** because its table is part of the contract's code.
  - Joinsplit's is at [0x540ffdf6…](https://explorer.testnet.chain.robinhood.com/address/0x540ffdf614200ffd0c1c230b1246ecaa82215a81), deployed for [5,766,678 gas](https://explorer.testnet.chain.robinhood.com/tx/0xcc56c68012d6062113ebfb61ef6cf706eee6dcb7dbadfee0c0f90a0df0b51ab4). It predates batch's slots; today's code uses about 650 more gas on a joinsplit, which doesn't change its charge.
  - Batch's is at [0x6329dae7…](https://explorer.testnet.chain.robinhood.com/address/0x6329dae70221518caef7bd7aed5cebb5dcd37e16), deployed for [6,533,167 gas](https://explorer.testnet.chain.robinhood.com/tx/0x49c2796a79e7420c49f7063cc88bd3de05e606d9211fb70fbbb4a4ae0e429443). Its code is 24,090 bytes, just under the 24,576-byte limit.
  - The first version is at [0xd5cfb963…](https://explorer.testnet.chain.robinhood.com/address/0xd5cfb963df9ea712c2a7d55b8aef44316098b2cc).
  - None of them is connected to any pool.

**A whole private transfer.** `contracts/test/WhirPool.t.sol` runs the real `Pool` contract on one transfer, a partial unshield with a relayer fee, with a hash-based proof in place of the UltraHonk one:

| Part | Gas |
|---|---|
| Base fee and calldata | 1.18M |
| Verifier | 1.16M |
| The pool's own work | 1.00M |
| **Total** | **3.33M** |

Today's transfers use 4.64M on testnet. In forge the same transfer with its UltraHonk proof takes only 3.46M, because Robinhood Chain charges 1.16M more than a local EVM for that verifier's elliptic-curve operations ([PHASE0.md](PHASE0.md)). The hash-based verifier uses none of those. It costs the same on testnet as in forge, so we expect 3.33M to hold there too, but a whole transfer hasn't been measured.

Adding the rest of today's transactions to the verifier's cost, a swap would come to about 3.8M (4.87M today), an order to 3.5M (4.57M) and a batch to 4.3M (4.87M). These three are estimates.

The two rates compared before building:

| | Opening | WHIR verification |
|---|---|---|
| 2^14 witness with its twin, rate 1/64 | 69.5 KB | 1.13M |
| 2^14 witness with its twin, rate 1/32 | 75.3 KB | 1.23M |

**Where to save gas next.** WHIR is still most of every circuit's verification: 0.82M of joinsplit's 1.16M. The largest saving we know of left is in the protocol rather than the code. The reference commits to the last folded vector, then sends it in the clear and checks 17 rows of that commitment against it. The WHIR paper's original final round checks the clear vector against the previous round's openings instead. Dropping the commitment would save roughly 7.5 KB of proof and 0.2M gas on a transfer (an estimate). But it changes the reference's protocol, so it needs its own soundness argument and a fork of the reference's prover.

**These times were measured with the first version.** Everything below was timed before the Merkle levels got their own rule. The vector sizes, the proof format and the WHIR parameters haven't changed, so we don't expect the times to be very different.

**Native proving time.** On an Apple M5 laptop (10 cores), median and range of 25 proofs:

| | 10 threads | 1 thread | Memory |
|---|---|---|---|
| Joinsplit | 0.30 s [0.18–0.42] | 0.94 s [0.72–1.20] | 282 MB |
| Swap | 0.26 s [0.19–0.39] | not timed | 282 MB |
| Order | 0.28 s [0.16–0.54] | not timed | 282 MB |
| Batch | 0.41 s [0.35–0.63] | 1.70 s [1.50–2.10] | 555 MB |

- **Grinding is a lottery,** which is where most of the spread comes from.
- **The times leave out solving the circuit,** which `nargo` or the browser does first.
- **Other programs were running.** As a check, WHIR.md's native benchmark (2^17, rate 1/32) was repeated before and after. On one thread it matched its earlier time (1.84–1.85 s against 1.8 s). On ten threads it took 0.37–0.49 s against 0.40 s, so the ten-thread column is good to about 20%.

**Browser proving time.** The same prover compiled to WebAssembly, in Chrome 159 on the same laptop, median and range of 25 proofs. These times include solving the circuit, with `noir_js`:

| | 10 threads | 4 threads | 1 thread | Memory, 10 threads / 1 |
|---|---|---|---|---|
| Joinsplit | **0.43 s** [0.29–0.50] | 0.52 s [0.41–0.65] | 1.60 s [1.34–2.02] | 189 / 168 MB |
| Swap | 0.39 s [0.30–0.47] | not timed | 1.57 s [1.35–1.88] | 189 / 169 MB |
| Order | 0.36 s [0.28–0.61] | not timed | 1.56 s [1.36–2.33] | 189 / 169 MB |
| Batch | 0.66 s [0.60–0.96] | not timed | 2.96 s [2.75–3.66] | 484 / 335 MB |

- **Slower than today's proof, but close with threads.** UltraHonk's joinsplit takes 0.27–0.33 s on ten threads and 0.8 s on one ([PHASE0.md](PHASE0.md) §7, an earlier session, without solving the circuit). One thread is where the difference shows: twice as long.
- **Nearly all of the time is the proof.** Solving the circuit took 5–10 ms, and up to 49 ms the first time. Filling in and checking the witness took at most 13 ms.
- **There is no setup file to download.** UltraHonk needs its CRS, which made up most of a 20 s first visit. This prover needs only its code: 2.3 MB threaded or 1.2 MB single-threaded, plus 4.0 MB for Noir's solver (all uncompressed).
- **Four threads get most of the gain.** Going from four to ten saves another 0.09 s.
- **The machine was steady.** WHIR.md's browser benchmark (2^17, rate 1/32), run before and after, took 3.35 s and 3.37 s on one thread (3.5 s in WHIR.md), and 0.72 s and 0.68 s on ten (0.71 s).
- **Threads need a cross-origin-isolated page and a nightly Rust toolchain.** Without isolation, the single-threaded build is the fallback.

**On a phone.** The threaded and single-threaded builds on an iPhone 17 Pro Max (iOS 27.2.1, Chrome, over HTTPS), one run of 50 proofs, circuit solving included:

| | Proofs | Median [range] | Memory |
|---|---|---|---|
| Joinsplit, 4 threads | 25 | **0.91 s** [0.72–1.14] | 176 MB |
| Swap, 4 threads | 5 | 0.91 s [0.76–1.14] | 176 MB |
| Order, 4 threads | 5 | 0.86 s [0.70–1.01] | 176 MB |
| Batch, 4 threads | 5 | 1.70 s [1.55–1.97] | 305 MB |
| Joinsplit, 1 thread | 10 | 2.27 s [1.68–2.48] | 168 MB |

- **Every proof finished, and all 50 were byte-identical to the native ones** for the same seeds.
- **No slowdown from heat** over the 3.4-minute run, with 1.5 s between proofs: the last five threaded joinsplits were no slower than the first five.
- **One worker made all the threaded proofs,** keeping its memory and threads. WHIR.md's phone runs showed why: a fresh worker for each proof runs out of shared memory on iOS. The shared memory's limit is also set to 1 GB instead of 4.
- **Starting up took 2.7 s once,** on the first threaded proof, after the download.
- **This is one top-end phone.** Older iPhones and Android phones haven't been measured, and neither has today's UltraHonk proof on any phone.

## What has been checked

**The translation from circuit to constraints.** `rust/whir-spike/constraints/model.py` reads the compiled circuits and their witnesses, then checks:
- **Holds.** Every constraint is satisfied by the real witness of each circuit.
- **Catches changes.** Every cell outside the permutations, digits and masks was changed one at a time, plus 300 others per circuit. Where the constraints accept a change, so does the original circuit: unused inverse hints, for example. There were no exceptions.
- **The argument is complete.** An honest prover is accepted, and a prover with a changed cell is rejected.
- **The verifier's shortcut is right.** Its evaluation of φ equals the full 2^14-term (batch: 2^15) definition, batch's 16 slots included.
- **The table describes the circuit, not one transfer.** Two unrelated transfers give byte-identical tables.
- **The Merkle rule means the same as the circuit.** Over a field of 13 elements, the new rule and the circuit's four equations agree on every possible input.
- **Only real Merkle levels get that rule.** The model recognises a level by its exact equations, and by nothing else using their inner values. We altered joinsplit in one place at a time: another value in those lines (random, or from a neighbouring level), a flipped sign, an extra constant, a missing line, or an inner value used elsewhere. None of the 11,723 altered circuits was accepted.

**The prover and the verifier.**
- **Three implementations agree.** The contract gets φ from the circuit's table, the Rust verifier from its full definition, and the model both ways.
- **The browser makes the same proofs.** With a fixed seed, the laptop's browser proofs of all four circuits are byte-identical to the native ones. That was repeated after the Merkle change, but not yet with EvmKeccak, which the browser build shares with the native one. With the first version, all 50 from the iPhone matched too.
- **Proofs with real randomness pass too.** The first version's Solidity verifiers, on a local chain, accepted 15 of 15 proofs made with the browser's own randomness, all different, and rejected 30 of 30 altered copies.
- **Dishonest provers fail.** Each of 29 departs from the protocol in one place and is honest everywhere else: a wrong S-box, digit, product, range-check digit or permutation input, a Merkle level that hashes something other than its node, a Merkle bit that isn't a bit, a changed constant cell, another root or amount, changed sumcheck messages, each of the six final values, and the twin's claim. Six of them are on batch, aimed at slot 9 rather than the slot the table lists: a range-check digit, a product and a permutation input in its rows, a free digit of 4, its order, and one of the batch's totals. Both verifiers reject all of them.
- **Tampering fails.** Flipping the lowest bit of any byte of a proof, 29,312 in turn, is rejected. So are another transfer's inputs, inputs at or above the modulus, another circuit's table and truncated or extended proofs.
- **The pool's protections still hold.** With a hash-based proof, a transfer can't be replayed, or redirected to another recipient, amount, nullifier or output.
- **The tests catch broken verifiers.** We removed or altered the contract's checks and terms one at a time, 90 in all, 25 of them in the slots' code. Each made a test fail, except for one length check, in two places, that another check already covers.
- **And the cheaper WHIR code.** 24 more, in the code those changes touched: the byte order, the row loops, the sorting, the Merkle loop, the stored tables, the query terms and the final check. 23 made a test fail. The one that didn't checks only half of the final polynomial's points. Every test proof is either right at all of them or wrong at nearly all, so a test would need a prover whose last commitment is wrong at a few rows only. Two new small proofs, with rows of two and of four, cover the loops' other paths.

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
2. **Soundness write-up.** The estimate above has to become a proof, together with WHIR's list decoding.
3. **Trusting the translation.** The model converts ACIR itself. A production version needs an independent check that the table matches the circuit, because an error there breaks soundness silently. The Merkle rule and the slots add to this: the model now also decides which lines of the circuit are Merkle levels, and which belong to which of batch's orders.

## Next steps

1. **Other phones:** an older iPhone and an Android phone. (A laptop and one top-end iPhone are done: see "Measured cost".)
2. **Cryptographer's review** of the zero-knowledge argument, alongside the review already planned for v1.
3. **A spike pool** on testnet.

## Reproduce

```bash
rust/whir-spike/constraints/run.sh        # circuits -> model checks, tables, and the prover's inputs (needs nargo)
rust/whir-spike/prover/run.sh             # complete proofs, honest and dishonest -> contracts/test/fixtures/whir-circuit/
rust/whir-spike/sol-fixtures/run.sh       # openings only: the twin14 and twin15 proofs, with the earlier fixtures
cd contracts && forge test --match-path "test/Whir*" -vv
```

To prove with fresh randomness instead of the fixtures' fixed seed, in `rust/whir-spike/prover`:

```bash
cargo run --release -- circuits/joinsplit.json circuits/joinsplit.gz proof.json
```

The browser version needs the toolchains in [wasm-bench/README.md](../../rust/whir-spike/wasm-bench/README.md) and `pnpm install` at the root. The laptop's measurements are in `rust/whir-spike/prover/results/browser-chrome.jsonl`, where `control` marks the WHIR.md benchmark. The iPhone's are in `browser-iphone.jsonl`, where `sha256` is the hash of the file the native program wrote for the same seed, at commit d388062.

```bash
rust/whir-spike/prover/web/build.sh
python3 rust/whir-spike/wasm-bench/serve.py rust/whir-spike/prover/web 8765 127.0.0.1
# http://127.0.0.1:8765/?runs=joinsplit,0;joinsplit,10&reps=25   circuit,threads (0 = the single-threaded build)
# http://127.0.0.1:8765/?runs=joinsplit,10&seed=0&keep=1         fresh randomness; proofs kept in window.__proofs

# On a phone: save its results, and put an HTTPS address in front (it is public while it runs). Then open /phone.html.
python3 rust/whir-spike/wasm-bench/serve.py rust/whir-spike/prover/web 8765 127.0.0.1 rust/whir-spike/prover/results/phone-events.jsonl
```

The reference's zero-knowledge mode, with the binary from WHIR.md (its fold sizes were swept, and the tables show the smallest proof):

```bash
./target/release/main -f Field256 --hash Keccak -d 14 -l 128 -p 20 -r 6 -i 3 -k 3 --schedule stepping --reps 3 --zk
```
