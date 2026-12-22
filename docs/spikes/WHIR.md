# Spike: WHIR as the hash-based commitment (2026-12-18)

The FRI spike ([HASH_VERIFIER.md](HASH_VERIFIER.md)) found two things:
- verifying a hash-based proof on Robinhood Chain costs about what today's BN254 verifier costs;
- a 128-bit FRI proof doesn't fit in one transaction (111–122 KB against a ~94 KB limit).

This spike asks whether WHIR, a newer hash-based polynomial commitment, gets 128 bits into one transaction, and which arithmetization a mainnet verifier should use.

> **Updated 2026-12-19: [CONSTRAINTS.md](CONSTRAINTS.md) replaces this page's recommendation.**
> - **Every figure here is for WHIR without zero-knowledge.** Shorproof needs it, and this page didn't say so. The reference's zero-knowledge mode takes the recommended shape from 88 KB to 175 KB.
> - **Our circuits fit in 2^14 values, not 2^17.** With a cheaper way to hide the witness, a 128-bit proof is about 72 KB and fits one transaction. A prover and a complete verifier for it now exist.
>
> The measurements below stand for the shapes they name. The full-verifier estimates, the two-transaction plan and the HyperPlonk recommendation are superseded.

**Status: commitment sizes, browser proving time and on-chain verification gas measured; the full-verifier figures are still a model.** Both proving and verification were measured for the commitment part of a proof only (see "Browser proving" and "On-chain verification"). The size model (`rust/whir-spike/estimate.py`) is checked against (see "How far to trust the model"):
- the FRI spike's measured proofs;
- four measured runs of the WHIR reference implementation over BN254's scalar field with keccak:
  - one at rate 1/2, which the model reproduces to within 53 bytes;
  - three at rate 1/64 (2^17 at 100 and 128 bits, and 2^18 at 128 bits). The model gives the same query count in every round. Over five inputs per shape, its sizes sit 0.7–1.0% above the mean and at or above the largest proof.

Still estimated: 2^18 at 100 bits, folding 4 at 2^17, and everything beyond the commitment opening.

## Short answer

- **The WHIR commitment alone gets 128 bits into one transaction.** For a 2^17-element witness at rate 1/64 with 24 bits of grinding, the proof **measured 60.2 KB at 100 bits and 79.7 KB at 128 bits (about 2.43M and 3.21M gas)**. FRI measured 85.2 KB and 111.5 KB on the same shape. That makes WHIR about 28–29% smaller.
- **A full verifier doesn't, for our circuits.** It must also open the circuit's fixed columns and carry the constraint check. That adds an estimated 26–33 KB, so 128 bits lands around **113 KB (about 4.5M gas)**. That's over the limit at rates a browser prover can handle.
- **Browser proving is the new constraint.** In Chrome on an M5 laptop, single-threaded, the 2^17 commitment at rate 1/64 takes 6.6–8.2 s (median, by grinding cap) and about 0.7 GB of memory. Today's whole UltraHonk joinsplit proves in 0.8 s single-threaded on the same laptop. Rate 1/32 with grinding capped at 20 bits halves both, to 3.4 s and 346 MB. Ten threads bring that to 0.7 s at 366 MB, so on a laptop the limit is now memory more than time. An iPhone 17 Pro Max takes 4.7 s on one thread, or 1.7 s on four with 482 MB. The proof grows to 87–88 KB: about 7% more gas than rate 1/64 at the same grinding cap, and about 10% more than at a 24-bit cap.
- **On-chain cost is the calldata, as assumed, and testnet agrees.** A Solidity verifier for the commitment opening runs in **1.48–1.49M gas** at the recommended shape. That stays below the calldata floor, so the transaction is charged the floor, **3.54–3.56M gas**, with about 0.63M gas of execution to spare (see "On-chain verification").
- **Recommendation:**
  - a multilinear, HyperPlonk-style constraint system over BN254's scalar field with WHIR as the commitment;
  - at 128 bits, verify in **two transactions**, at **rate 1/32 with a 20-bit grinding cap**;
  - don't use the Spartan/R1CS route as it stands (see "Arithmetization").

  A one-transaction verify only works up to about 100 bits, and only at rate 1/64 (about 86.4 KB, about 3.5M gas), which is the slower prover. At rate 1/32 with a 20-bit cap the 100-bit verifier comes to about 98 KB, over the limit.
- **The field stays BN254's scalar field.** Our note commitments are Poseidon2 over that field, so moving to a small field (Goldilocks, BabyBear) would mean a new pool and new notes. The WHIR reference implementation supports this field directly.

## What was estimated

WHIR commits to a vector (a multilinear polynomial) with Reed–Solomon codewords and Merkle trees, like FRI. Each round folds the polynomial by 2^k, which brings the code rate down and cuts the queries the next round needs. FRI's query count stays flat from layer to layer; WHIR's falls round by round. That's where the savings come from.

The model follows the soundness rules in the reference implementation (the ProveKit whitepaper bounds, §6.4):
- **Decoding regime.** Johnson (proven). A query at rate ρ gives −log2(1.05·√ρ) bits, so about log2(1/ρ)/2. That's the same accounting the FRI spike used, so the two compare fairly.
- **Round structure.** Each round has k sumcheck steps (3 field elements each) and out-of-domain samples, which come to 1 here because the field is large. It opens t queries, each one a leaf of 2^k field elements with a deduplicated Merkle multiproof. A new oracle is committed with the inverse rate up by k−1 bits (the "stepping" schedule). Grinding of up to the stated bits lowers the query count.
- **Final round.** The last polynomial is sent in the clear, plus the final queries.
- **Encoding.** Every field element and hash is 32 bytes (BN254 Fr, keccak).
- **Gas.** 21,000 + 40 × proof bytes, the calldata floor the FRI spike measured. The floor binds whenever execution costs less than 24 gas per proof byte. The FRI verifier's execution came to about 1.6M–2.5M gas on 75–93 KB proofs, below that line. WHIR's verifier stays below it too, measured: see "On-chain verification".

## Results

Our circuits are all in the 2^14 size class: joinsplit 14,446 gates, swap 16,046, order 16,326, batch 13,935. With about 8 witness columns, the committed witness is about 2^17 elements; 2^18 leaves headroom.

**Commitment opening only**, at the smallest size found with rate 1/16–1/64, folding 3–5 and grinding 16–24 bits:

| Witness | Classical bits | Best shape | Proof | Est. gas | One tx? |
|---|---|---|---|---|---|
| 2^17 | 100 | rate 1/64, k=3, grind 24 | **60.2 KB measured** (model 60.5 KB) | 2.43M | yes |
| 2^17 | 128 | rate 1/64, k=3, grind 24 | **79.7 KB measured** (model 80.6 KB) | 3.21M | yes |
| 2^18 | 100 | rate 1/64, k=4, grind 24 | 65.2 KB (model only) | 2.63M | yes |
| 2^18 | 128 | rate 1/64, k=4, grind 24 | **84.9 KB measured** (model 85.7 KB) | 3.42M | yes |

The reference prints sizes in KiB to one decimal (58.8, 77.8 and 82.9 KiB); the KB figures convert those, so they are good to about ±0.1 KB.

**Against FRI on the same shape** (2^17, rate 1/64, grind 24):

| | 100 bits | 128 bits |
|---|---|---|
| FRI, measured | 85.2 KB, 3.49M gas | 111.5 KB, 4.47M gas (doesn't fit) |
| WHIR k=3, measured | 60.2 KB, 2.43M gas | 79.7 KB, 3.21M gas |
| WHIR k=4, estimated | 61.8 KB | 81.7 KB |

Queries per round for WHIR k=3: 26, 20, 16, 13, 11 at 100 bits and 36, 27, 22, 18, 16 at 128 bits, the same in the model and the measured runs. FRI makes 26 and 36 queries in every layer.

**Full verifier**, estimated as the commitment opening plus:
- the constraint check: a zerocheck and a permutation/lookup sumcheck, about 14 rounds each, plus column evaluations, about 7 KB in all;
- opening a second, fixed commitment to the circuit's selector columns (about 2^18 elements, committed once at setup) at the first round's query positions.

| Witness | Classical bits | Proof | Est. gas | One tx? |
|---|---|---|---|---|
| 2^17 | 100 | 86.7 KB | 3.49M | yes |
| 2^17 | 110 | 96.8 KB | 3.89M | no |
| 2^17 | 128 | 113.7 KB | 4.57M | no |
| 2^18 | 100 | 95.4 KB | 3.84M | no |
| 2^18 | 128 | 125.9 KB | 5.06M | no |

These rows use the modelled commitment size. At the measured shapes the model ran 0.3–0.9 KB high. Corrected, 2^17 is about 86.4 KB at 100 bits (fits) and 112.8 KB at 128 bits (doesn't), and 2^18 at 128 bits is about 125.1 KB. None of the one-tx answers change.

Rates below 1/64 shrink proofs further (1/256 gives 72.9 KB for the 128-bit commitment alone). But the prover then works on a 2^25-element domain, which took 12 s and about 1 GB natively in the FRI spike. That doesn't suit a browser wallet, so rates are capped at 1/64 here. The browser measurements below argue for 1/32. At that rate, with a 20-bit cap, the 128-bit full verifier comes to about 126 KB (about 5.1M gas) over two transactions. *(Corrected 2026-12-19: this said 121 KB and 4.9M gas, which counted the larger commitment opening but not the larger selector opening.)*

## Browser proving

This measures the commitment part of a proof: one commit and one opening of a 2^17-element vector. Setup:
- **Machine.** Chrome 159 on an Apple M5 laptop (10 cores, 16 GB), the same machine class as the Phase 0 bb.js numbers.
- **Threads.** Single-threaded WebAssembly in a Web Worker first; ten threads are under "With threads" below.
- **Harness.** `rust/whir-spike/wasm-bench`, which calls the reference implementation at the commit measured above. It also builds natively, single-threaded, for comparison.
- **Inputs.** Five different inputs per shape, because both grinding time and proof size depend on the input. Times are medians, with the range.

All rows are 128 bits, k=3, 2^17:

| Rate | Grinding cap | Proof (5 inputs) | Calldata gas (mean) | Browser, median [range] | Native, 1 thread | Memory (first proof) |
|---|---|---|---|---|---|---|
| 1/64 | 24 | 78.9–80.4 KB | 3.22M | 8.2 s [7.4–11.7] | 4.6 s | 682 MB |
| 1/64 | 20 | 81.5–82.5 KB | 3.30M | 6.8 s [6.6–7.2] | 3.5 s | 682 MB |
| 1/64 | 16 | 84.7–85.4 KB | 3.42M | 6.6 s [6.5–6.7] | 3.3 s | 682 MB |
| **1/32** | **20** | **87.0–88.3 KB** | **3.53M** | **3.4 s [3.2–4.0]** | **1.8 s** | **346 MB** |
| 1/16 | 20 | 94.5–96.6 KB | 3.85M | 1.9 s [1.8–2.1] | 1.0 s | 178 MB |

Also at rate 1/64 with a 24-bit cap:
- **2^17 at 100 bits:** 59.2–60.4 KB, 16.5 s [12.3–17.7] in the browser, 11.3 s native, 682 MB.
- **2^18 at 128 bits (k=4):** 84.3–85.6 KB, 15.8 s [13.9–16.6] in the browser, 8.9 s native, 1,330 MB.

What this shows:
- **Rate 1/64 is too heavy for a browser wallet.** The commitment alone takes 6.6–8.2 s and about 0.7 GB, and 2^18 needs 1.3 GB. For comparison, today's whole UltraHonk joinsplit proof takes 0.8 s single-threaded (0.3 s on 10 threads) on the same laptop.
- **Rate 1/32 with a 20-bit grinding cap is the better default.** It halves time (3.4 s) and memory (346 MB) for about 5.6 KB more proof than rate 1/64 at the same cap (about 220k more gas, 7%). The commitment still fits one transaction.
- **Rate 1/16 halves time and memory again** (1.9 s, 178 MB), but costs about 17% more gas than 1/64 at the same cap, and its commitment alone can exceed 94 KB. That matters less at 128 bits, where the full verifier takes two transactions anyway. It's the fallback if phones need it.
- **Cap grinding at 20 bits.** A 24-bit cap saves about 2 KB of proof but adds 1.4 s at the median and a long tail (up to 11.7 s), because the nonce search is random. Going below 20 bits saves little time (6.6 s at 16 against 6.8 s at 20) and grows the proof. The worst case is 100 bits with a 24-bit cap: 16.5 s, because fewer queries are needed and the prover grinds the most.
- **WebAssembly runs at about half native speed.** Committing is 2.0–2.1× slower than native, opening 1.4–1.9× (keccak grinding loses less than field arithmetic does). WebAssembly has no 64×64→128-bit multiply for 256-bit field arithmetic. bb.js uses hand-tuned WebAssembly arithmetic and the WHIR reference doesn't, so there is likely room to speed it up.
- **Memory is the high-water mark.** It's measured as WebAssembly linear memory after a fresh worker's first proof; that memory never shrinks, so this is the peak. Repeated proofs in the same worker grew it to 938 MB at rate 1/64 (allocator fragmentation). At rate 1/32 it levels off: 482 MB from the second proof to the 25th on four threads, so one worker can be reused.
- **Browser and native agree.** For every input (35 of 35), browser and native produced proofs of byte-identical size, and every browser proof verified in the browser in about 1 ms.

### With threads

The same bench built with rayon on Web Workers that share one memory, with other apps closed. Each shape has 10 samples: the five inputs, then the whole list again in reverse order. Ten threads, 2^17 at 128 bits with k=3 unless noted:

| Shape | Grinding cap | Browser, 1 thread | Browser, 10 threads, median [range] | Native, 10 threads | Memory (first proof) |
|---|---|---|---|---|---|
| 1/64 | 24 | 8.2 s | 1.7 s [1.4–2.9] | 1.2 s | 702 MB |
| 1/64 | 20 | 6.8 s | 1.2 s [1.2–1.6] | 0.8 s | 702 MB |
| 1/64 | 16 | 6.6 s | 1.2 s [1.2–1.2] | 0.6 s | 702 MB |
| **1/32** | **20** | **3.5 s** | **0.71 s [0.61–0.87]** | **0.40 s** | **366 MB** |
| 1/16 | 20 | 1.9 s | 0.43 s [0.34–0.45] | 0.26 s | 198 MB |
| 1/64, 100 bits | 24 | 16.5 s | 4.5 s [3.1–5.4] | 4.2 s | 702 MB |
| 1/64, 2^18, k=4 | 24 | 15.8 s | 3.3 s [2.6–3.6] | 2.1 s | 1,350 MB |

The 1/32 one-thread time was re-measured in the same session; the others come from the first table.

At the recommended shape (rate 1/32, 20-bit cap), by thread count:

| Threads | 1 | 2 | 4 | 6 | 8 | 10 |
|---|---|---|---|---|---|---|
| Browser | 3.5 s | 1.9 s | 0.99 s | 0.90 s | 0.77 s | 0.71 s |
| Native | 1.8 s | 0.95 s | 0.52 s | 0.44 s | 0.41 s | 0.40 s |

What this shows:
- **Ten threads make the recommended shape 5 times faster,** 3.5 s down to 0.71 s. Four threads already give 3.6 times; the gains are small after that.
- **On a laptop, time is no longer the problem.** The commitment still takes over twice as long as today's whole UltraHonk joinsplit on 10 threads (0.3 s), and the rest of the prover comes on top.
- **Threads don't reduce memory.** They add about 2 MB each, so rate 1/64 still needs 0.7 GB. That keeps rate 1/32 with a 20-bit cap as the recommendation, even though 1/64 now proves in 1.2 s.
- **100 bits at a 24-bit cap stays slow** (4.5 s). The opening takes 3.8 s of that, mostly grinding, and takes the same 3.8 s natively on ten threads.
- **The proofs don't change.** All 130 threaded-session browser proofs and all 120 threaded native proofs are byte-identical (by digest) to the single-threaded native proof for the same input.
- **The threaded build needs a nightly Rust toolchain** and a rebuilt standard library. Shipping it in a wallet means pinning that nightly, and keeping a single-threaded build for browsers without shared memory. Threading support itself costs no speed: on one thread, both builds take 3.5 s.

### On a phone

An iPhone 17 Pro Max (iOS 27.2.1), over HTTPS, at 2^17 and 128 bits with a 20-bit grinding cap. Chrome 159 and Safari 27.2 both use Apple's WebKit.

**One worker reused for every proof,** keeping its shared memory and thread pool. Rate 1/32, four threads, 25 proofs in a row:

| Browser | Finished | Median [range] | First five, last five | Memory |
|---|---|---|---|---|
| **Chrome** | **25 of 25** | **1.7 s [1.6–2.1]** | 1.7 s, 1.7 s | 354 MB, then **482 MB** from the second proof on |
| **Safari** | **25 of 25** | **1.7 s [1.6–2.1]** | 1.7 s, 1.9 s | the same |

**A fresh worker for every proof,** in Chrome:

| Rate | Threads | Proofs | Median [range] | Laptop | Memory |
|---|---|---|---|---|---|
| **1/32** | **1** | **10** | **4.7 s [4.0–5.7]** | 3.5 s | **346 MB** |
| 1/32 | 2 | 4 | 3.0 s [2.4–3.1] | 1.9 s | 350 MB |
| 1/32 | 4 | 3 | 1.7 s [1.7–2.2] | 0.99 s | 354 MB |
| 1/32 | 6 | 2 | 1.5 s [1.4–1.6] | 0.90 s | 358 MB |
| 1/16 | 1 | 5 | 2.4 s [2.2–2.5] | 1.9 s | 178 MB |
| 1/16 | 4 | 3 | 1.1 s [1.0–1.3] | not measured | 186 MB |

The threaded rows have few samples, because some threaded proofs failed (below). They come from a second run that mixed the shapes and reloaded the page after every proof. An earlier back-to-back run slowed down as it went (two threads: 2.8 s to 4.4 s), from heat or memory pressure.

What this shows:
- **Rate 1/32 works on this phone.** With four threads it takes 1.7 s, against 0.99 s on the laptop. One-thread proofs take about a third longer than on the laptop, and none of the 15 over HTTPS failed. This is a top-end phone, so older ones will be slower and may have less memory.
- **Threads are dependable only if the memory is reused.** With a fresh worker per proof, repeated threaded proofs ran out of memory: the browser killed the tab twice and refused to create the shared memory 7 times, even with a page reload between proofs. Shared memory from finished workers appears to be released late. With one reused worker, all 50 proofs finished.
- **So a wallet should start one worker and thread pool and keep them,** with a single-threaded fallback. The cost is holding 482 MB between proofs. Not tested: the same thing inside a full wallet page, or after the browser has been in the background for a while.
- **Serve it over HTTPS.** Over plain `http://` on the local network, the same phone took 64 s at rate 1/16 and 127 s at 1/32, about 27 times longer, with identical proofs. That fits WebKit's Enhanced Security mode, which can apply to plain-http pages and turns off compilation, but the cause isn't confirmed.
- **The proofs match.** Every proof that reached the results server (64 over HTTPS, 13 over http) is byte-identical (by digest) to the native one. The server lost its connection during the Safari run and received 6 of the 25, so the other 19 times come from the phone's screen. The page lists a proof only after verifying it.

Not measured yet:
- **The rest of the prover:** witness generation, the constraint-check sumchecks, and opening the selector commitment. A full proof will take longer than these numbers.
- **Other devices.** Older iPhones, Android and Firefox. Older phones favour rate 1/16 if 1/32 is too slow or too large for them.

## On-chain verification

`contracts/src/spikes/WhirSpikeVerifier.sol` verifies one commitment opening. It's a spike: no constraint system, not audited, and not connected to any pool.

**These figures are from the first version.** The verifier now hashes its Merkle trees in the EVM's byte order and runs tighter loops ([CONSTRAINTS.md](CONSTRAINTS.md), "Cheaper WHIR"). At the recommended shape its execution is now 1.14–1.15M gas instead of 1.48–1.49M. The proofs are the same size, so the floor, which is what's charged, hasn't moved.

Measured with forge (solc optimizer, no via-IR), with proof, point and value sent as calldata:

| Shape (2^17, k=3) | Proof | Execution | Total without the floor | Floor, which is what's charged |
|---|---|---|---|---|
| **1/32, 20-bit cap, 128 bits** (3 inputs) | 87.5–88.1 KB | **1.48–1.49M** | 2.91–2.93M | **3.54–3.56M** |
| 1/64, 24-bit cap, 128 bits | 80.0 KB | 1.34M | 2.65M | 3.24M |
| 1/16, 20-bit cap, 128 bits | 97.3 KB (over the ~94 KB limit) | 1.66M | 3.24M | 3.92M |
| 1/64, 20-bit cap, 100 bits | 63.9 KB | 1.09M | 2.14M | 2.59M |

"Total without the floor" is 21,000 + 16 gas per nonzero byte (4 per zero byte) + execution. The chain charges the larger of the last two columns.

**On testnet** (chain 46630, 2026-12-19), the same three proofs at the recommended shape cost exactly what forge predicted:

| Input | Testnet gas | Forge floor | Execution on the live contract |
|---|---|---|---|
| 1 | [3,535,690](https://explorer.testnet.chain.robinhood.com/tx/0x5d92858fc645443de363d072caac6636ee25187248d355e598964cab49961d2c) | 3,535,690 | 1,483,896 |
| 2 | [3,560,580](https://explorer.testnet.chain.robinhood.com/tx/0x0ac246b49da1a8fe4d6a89a46575be2602e812d804bb2ce825afc6bc38293005) | 3,560,580 | 1,487,956 |
| 3 | [3,541,880](https://explorer.testnet.chain.robinhood.com/tx/0xefcc3055846fa64198761fcf433cdae01b9b51143502ada836359a8fcd96f645) | 3,541,880 | 1,484,951 |

A receipt shows only the floor, so execution was read with free simulated calls to the deployed contract. It's 0.03% below the forge figures. At the testnet gas price of 0.01 gwei, one verification costs about 0.000036 ETH. The contract is at [0x958b0db0…](https://explorer.testnet.chain.robinhood.com/address/0x958b0db07c2d9143f384f2969e564dbfd55979aa), deployed for [2,227,305 gas](https://explorer.testnet.chain.robinhood.com/tx/0xf0be921c003d939ba20d63965a0488158456fd9bb9b1dd897d210133235ffeef).

What this shows:
- **The gas estimates above hold.** Execution is 41–42% of the charge in every row, so proof size alone sets the price.
- **About 0.63M gas of execution is already paid for** at the recommended shape. A constraint check that costs less than that adds only its calldata.
- **Openings are nearly the whole proof.** Rows and Merkle siblings make up 85.1–85.7 KB of it; the transcript messages are 2.4 KB. Checking them takes about 13 gas per byte (12.6–15.0 by round), against the 24 at which execution would start to cost extra.
- **Where execution goes,** approximately: Merkle paths 0.52M, reading and folding rows 0.33M, the query terms of the final check 0.20M, query points 0.14M, sorting queries 0.11M. The rest is mostly the transcript.
- **Cheaper is possible, and wouldn't change the price.** The reference writes field elements little-endian, and swapping the bytes of each one costs about 0.18M in all. A big-endian encoding would avoid that.
- **One compiler setting matters.** At the repo's 200 optimizer runs, solc rebuilds 32-byte constants inside the hot loops, which costs 24% more execution. This contract alone is compiled at 1,000,000 runs (`contracts/foundry.toml`); the bytecode of the others is unchanged.

**These are not the same proofs as in the browser runs.** The reference's default transcript hash is TurboSHAKE128, which the EVM has no opcode for. `rust/whir-spike/sol-fixtures` runs the same reference prover with a keccak256 transcript, using the transcript library's own adapter, and checks every proof with the reference verifier. Query counts are unchanged and sizes match the browser runs' ranges, except that the one rate-1/16 proof is 0.7 KB above the largest of those five. The browser prover would need the same switch; its proving time with a keccak transcript hasn't been measured. *(Since done, for complete proofs: see [CONSTRAINTS.md](CONSTRAINTS.md).)*

Checks:
- **Valid proofs:** accepted at all four shapes and at three small test shapes.
- **Tampering:** every byte of two small proofs (13,080 and 3,240 bytes) was flipped one at a time, and every change was rejected. At the recommended shape a sample was flipped (every 31st transcript byte and every 1,021st opening byte), with the same result.
- **Dishonest provers:** a proof of a false value, a final vector that differs from the committed one, and an all-zero vector are each rejected by the check meant to catch them.
- **Missing checks:** 23 versions of the verifier, each with one check removed, all fail the test suite.
- **On the live contract:** a wrong value, a flipped transcript byte and two flipped opening bytes were each rejected, in simulated calls.
- **A second local measurement:** on a local node, the gas charged equals the floor exactly for all six proofs, and opcode traces of two of them give execution within 0.04% of the forge figures.

Not done:
- **The constraint check and the selector opening.**
- **A security review.** The parameters come from the reference's derivation and are fixed when the contract is deployed. The contract doesn't judge whether they are secure.

## How far to trust the model

- **Merkle openings, checked.** Run on the FRI spike's tree shapes and query counts, the multiproof model gives sibling counts within 1–2% of the measured proofs at every layer. Measured against modelled siblings at 100 bits: 456/454, 378/375, 306/298, 224/220, 152/142, 66/67. At 128 bits: 617/611, 497/502, 392/395, 289/287, 180/179, 76/78.
- **Query counts, checked.** The same Johnson accounting gives FRI's measured 26 queries (100 bits) and 36 (128 bits).
- **WHIR at rate 1/2, checked.** The reference implementation (`Field256`, which is BN254's scalar field, with keccak) was run at 2^17, rate 1/2, k=4, 100 bits, grinding 20, with its default adaptive rate schedule:
  - It chose 187, 87, 56 and 33 queries per round. The model gives the same four numbers.
  - The proof was 223,949 bytes (218.7 KiB). Given that run's round layout, the model gives 224,002 bytes.
  - Proving took 0.27 s natively, verifying 1.2 ms, and the verifier computed 2.3k hashes.
  - The same shape under the stepping schedule models at 186 KB. At weight 0.5 the adaptive default trades proof size for less encoding work, so the tables use stepping (`RateSchedule::Stepping` in the reference).
- **WHIR at the recommended shapes, checked.** Same field and hash, rate 1/64, grinding up to 24 bits, stepping schedule:

  | Shape | Queries per round (measured = model) | Measured | Model | Commit + open (native) | Verify | Verifier hashes |
  |---|---|---|---|---|---|---|
  | 2^17, 100 bits, k=3 | 26, 20, 16, 13, 11 | 58.8 KiB (~60.2 KB) | 60,520 B (+0.5%) | 0.40 + 1.8 s | 0.57 ms | 1.4k |
  | 2^17, 128 bits, k=3 | 36, 27, 22, 18, 16 | 77.8 KiB (~79.7 KB) | 80,586 B (+1.2%) | 0.50 + 1.1 s | 0.72 ms | 1.8k |
  | 2^18, 128 bits, k=4 | 36, 24, 18, 14 | 82.9 KiB (~84.9 KB) | 85,734 B (+1.0%) | 0.69 + 2.8 s | 0.61 ms | 1.5k |

  - The round layouts match the model's. At k=3: four folding rounds (inverse rate 2^6, 2^8, 2^10, 2^12), then a final round at 2^14 that sends 32 coefficients in the clear. At k=4 on 2^18: three rounds (2^6, 2^9, 2^12), then a final round at 2^15 with 64 coefficients.
  - Grinding per round came in under the 24-bit cap: just enough for each round's whole number of queries (for example 22.5, 21.9, 19.6 and 21.3 bits at 2^17 and 128 bits).
  - The 100-bit run took longer to open than the 128-bit run. It ground more: about 28M expected hashes against 13M. The browser runs confirm that grinding is a large share of proving time (see "Browser proving").
  - Proof size depends on the input by about ±1%, because the queried positions decide how much the Merkle paths overlap. Over five inputs per shape (the browser runs), the model's size sits 0.7–1.0% above the mean and at or above the largest proof (80,586 B against at most 80,424 B, 60,520 against 60,424, and 85,734 against 85,600).
- **Not checked yet:**
  - 2^18 at 100 bits and folding 4 at 2^17 (both model only);
  - how its joint opening of two commitments shares data;
  - the real size and Solidity execution cost of the constraint-check part.

  The selector-opening term is the roughest piece, and it is what decides one transaction or two.

## Arithmetization

*Superseded by [CONSTRAINTS.md](CONSTRAINTS.md).*

- **Spartan over R1CS (the ProveKit route).** ProveKit compiles Noir to R1CS and proves with Spartan plus WHIR, so it would reuse our circuits most directly. But Spartan's verifier must evaluate the R1CS matrices at a random point. Done directly, that costs time linear in the matrices' nonzero entries: about 400k for a 2^17 system, so over 1M modular multiplications. That's far past the 32M-gas transaction limit, before even storing the matrices. ProveKit's on-chain path compresses the proof with a Groth16 wrapper, which is a BN254 pairing proof and exactly what we're replacing. Committing the matrices instead (Spark-style) makes the matrix check succinct, but adds several more opened commitments and memory-checking arguments, so proofs grow past the HyperPlonk estimate above.
- **HyperPlonk-style multilinear constraints (recommended).** The circuit's gates become fixed selector columns, committed once at setup, plus witness columns committed per proof. A zerocheck sumcheck proves the gate constraints, and a permutation/lookup sumcheck proves the wiring. The verifier's work is logarithmic in circuit size, plus one batched WHIR opening of the witness and selector commitments at the sumcheck point. That's what the full-verifier rows above estimate. It maps closely onto the UltraHonk gate structure our circuits already compile to, but it needs our own backend from Noir's ACIR to this constraint system. No off-the-shelf Noir backend produces WHIR proofs with an EVM verifier.
- **AIR over a small field (Plonky3 and similar).** This means rewriting every circuit, and moving off BN254's field changes every note commitment. Not worth it for us.

## Two-transaction verification

*No longer needed for the pool's circuits: see [CONSTRAINTS.md](CONSTRAINTS.md).*

At 128 bits the proof is split after the first round. Sizes are for the recommended shape (rate 1/32, 20-bit cap):
1. **First transaction, about 68 KB.** The constraint check (6.7 KB, estimated), the first round's messages, and the first round's openings of the witness (29.9 KB measured) and of the selectors (31.2 KB modelled). It stores one 32-byte hash of the verifier's state: the transcript, the running claim, the challenges and the query points so far.
2. **Second transaction, about 60 KB.** That state again (about 2 KB), the remaining messages, and the openings of rounds two to five (55.4 KB measured). It checks the state against the stored hash, finishes verification and runs the pool action.

*(Corrected 2026-12-19: this used to put every opening in the second transaction. Measured, that would be about 117 KB, over the ~94 KB limit.)*

Overhead is one extra base fee, a fresh storage slot and the repeated state: roughly 0.15M gas, about 3%. The relayer also has to handle a two-step flow, where the pool action happens only in the second transaction and the first can be safely abandoned. Both halves should stay below the calldata floor: openings run at about 13 gas per byte against the 24 that would cost extra.

## Next steps

The plan continues in [CONSTRAINTS.md](CONSTRAINTS.md). From this page, still open:

1. **Other phones.** Measure an older iPhone and an Android phone, with one reused worker. (One top-end iPhone is done: see "On a phone".)
2. **Watch:** `perL1CalldataByte` (still 0) and the Stylus pause (still paused).

## Reproduce

```bash
python3 rust/whir-spike/estimate.py whir_estimates.json   # sweeps 2^16–2^20, 100/128 bits, rates 1/2–1/64, k = 3–6, grinding 16/20/24; then the full-verifier rows and the two-transaction split
```

The measured runs used the reference implementation (github.com/WizardOfMenlo/whir), built with `cargo build --release --bin main`:

```bash
./target/release/main -f Field256 --hash Keccak -d 17 -l 100 -p 20 -r 1 -k 4 -i 4 --reps 20                        # rate 1/2, adaptive
./target/release/main -f Field256 --hash Keccak -d 17 -l 100 -p 24 -r 6 -k 3 -i 3 --schedule stepping --reps 20    # 2^17, 100 bits
./target/release/main -f Field256 --hash Keccak -d 17 -l 128 -p 24 -r 6 -k 3 -i 3 --schedule stepping --reps 20    # 2^17, 128 bits
./target/release/main -f Field256 --hash Keccak -d 18 -l 128 -p 24 -r 6 -k 4 -i 4 --schedule stepping --reps 20    # 2^18, 128 bits
```

The browser and native runs, single-threaded and threaded: see [rust/whir-spike/wasm-bench/README.md](../../rust/whir-spike/wasm-bench/README.md). Raw results are in its `results/` folder.

The Solidity verifier:

```bash
rust/whir-spike/sol-fixtures/run.sh                                        # proofs -> contracts/test/fixtures/whir-spike/
cd contracts && forge test --match-path test/WhirSpikeVerifier.t.sol -vv   # gas table and rejection tests
WHIR_SWEEP_STEP=1 forge test --match-path test/WhirSpikeVerifier.t.sol --match-test Tampering --gas-limit 1000000000000   # flips every byte of the small proofs
```
