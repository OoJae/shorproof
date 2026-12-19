# Spike: verifying a hash-based proof on Robinhood Chain (2026-12-11)

No mainnet pool opens on BN254 proofs (CLAIMS.md), so mainnet needs proofs whose soundness rests on hashes. This spike answers the first question: **what does verifying a hash-based proof cost on Robinhood Chain, and does it fit in a transaction?**

## Short answer

- **It costs about the same as today's verifier.** At 100 bits of proven soundness, real verify transactions on testnet used **2.97M–3.81M gas**. The BN254 UltraHonk verifier used **3.49M** (PHASE0.md).
- **The cost is calldata, not computation.** Data-heavy transactions pay the EIP-7623 floor of 40 gas per nonzero byte. Verification itself (1.6M–2.5M gas) stays under that floor, so a transaction costs about **21,000 + 40 gas × proof bytes**.
- **The hard limit is transaction size.** The chain includes transactions up to at least 94,000 bytes, but not 100,000. 100-bit proofs (74–93 KB) fit. 128-bit proofs with plain FRI (111–122 KB) do not.
- **Mainnet should aim higher than 100 bits classical.** A quantum attacker gets roughly a square-root speed-up when searching for lucky Fiat–Shamir challenges, grinding included. So the next step is a smaller-proof commitment scheme (WHIR) in the same harness, with a two-transaction fallback.

## What was built

- **`rust/fri-spike`** is a prover for a DEEP-FRI batch opening over BN254's scalar field.
  - **Field.** It's the field our Noir circuits already use, so Poseidon2 stays native.
  - **Columns.** `w` random polynomials of degree < N stand in for a circuit's committed columns. They are evaluated on a domain of size N / rate and committed in one keccak Merkle tree, with one leaf per row.
  - **Openings.** The columns are opened at an out-of-domain point z and at z·ω (as transition constraints need).
  - **FRI.** The DEEP quotient goes through FRI with arity `a`, keccak Merkle trees over cosets, and proof-of-work grinding. The final polynomial is sent in the clear.
  - **Multiproofs.** Merkle openings are deduplicated, so siblings shared by several queries are sent once.
- **`contracts/src/spikes/FriSpikeVerifier.sol`** verifies those proofs.
  - Hot loops (sorting, Merkle multiproofs, Horner sums, coset folds, exponentiation) are in inline assembly.
  - It refuses parameters below 100 bits of query soundness.
  - Tests verify real proofs and reject a flipped byte in every section, as well as truncated proofs and trailing data (`contracts/test/FriSpikeVerifier.t.sol`).
- **Security accounting.** Query soundness uses the proven Johnson bound, not the conjectured one: each query gives log2(1/rate)/2 − 0.044 bits. The 254-bit field makes the commit-phase and out-of-domain terms negligible.

**This is not a full SNARK.** No constraint system sits behind the columns. It measures the commitment-opening part, which dominates proof size and verifier cost in every hash-based SNARK. "What a full verifier adds" below estimates the rest.

## Chain limits (measured on testnet, 2026-12-11)

- **Calldata pricing.**
  - `ArbGasInfo.getPricesInWei()` reports `perL1CalldataByte = 0` on testnet and mainnet, so there's no L1 data charge today.
  - A 94,000-byte transaction with no execution used exactly 21,000 + 40 × 94,000 = 3,781,000 gas, which is the EIP-7623 floor ([0xaef594b8…](https://explorer.testnet.chain.robinhood.com/tx/0xaef594b8e09a8b7daa21526607cbb62a5fa562a236c354a4e359e7124dcee5ef)).
  - A transaction pays 21,000 + max(16 per nonzero byte + execution, 40 per nonzero byte).
- **Transaction size.** 94,000 bytes of calldata was included. 100,000 and 120,000 bytes were accepted by the RPC but never included, and the sender's nonce stayed free. That fits a sequencer size limit of about 95 KB; treat 94 KB as the budget.
- **Gas.** `getGasAccountingParams()` gives a 32M per-transaction limit on both networks.

## Results

Proofs come from `rust/fri-spike/run.sh` on a 10-core laptop. "Native prove" is the opening prover only, multi-threaded. Each testnet transaction called `verify(bytes)` on the spike verifier at [0x8b212683…](https://explorer.testnet.chain.robinhood.com/address/0x8b2126834eb77ddc5471721d6f9cd3c48b502cbe) (a via-ir build). "Forge" is the same proof in `forge test` with the default build. It matches the chain to within about 1,000 gas once the harness's own call overhead is subtracted.

| Proof shape | Rate | Grind | Classical bits | Queries | Proof | One tx? | Testnet gas | Forge gas | Native prove |
|---|---|---|---|---|---|---|---|---|---|
| 1 column, 2^17 (Spartan-style) | 1/256 | 24 | 100 | 20 | 74.1 KB | yes | [2,974,880](https://explorer.testnet.chain.robinhood.com/tx/0xca841a102253e1ec91b422daf2be398a88e141fb882043ceee21d1693f871022) | 2,974,880 | 12.2 s |
| 8 columns, 2^14 | 1/64 | 16 | 100 | 29 | 74.7 KB | yes | [3,168,283](https://explorer.testnet.chain.robinhood.com/tx/0xb4bdb03df90f2505da299bdba92a55c6724cd96e002c28a40078067d7dfb1908) | 2,998,781 | 0.7 s |
| 32 columns, 2^14 | 1/128 | 24 | 100 | 22 | 81.4 KB | yes | [3,267,880](https://explorer.testnet.chain.robinhood.com/tx/0x59c077734c9331fe9f8e7c6085a79430d1de7bb2c29e06e1a55317874ea71905) | 3,267,880 | 8.7 s |
| 1 column, 2^17 | 1/64 | 24 | 100 | 26 | 85.2 KB | yes | [3,494,704](https://explorer.testnet.chain.robinhood.com/tx/0x834d3b8c2916c61db6341f8ffd8f74c6919ad3676352e8fd2cff3d31a51f9579) | 3,417,790 | 3.1 s |
| 32 columns, 2^14 | 1/64 | 24 | 100 | 26 | 90.2 KB | yes | [3,619,160](https://explorer.testnet.chain.robinhood.com/tx/0xa9b3da47f126ec7807184732f364b644c3477e30bf6254a168e19f851f54e4de) | 3,619,160 | 5.0 s |
| 1 column, 2^17 | 1/64 | 16 | 100 | 29 | 92.8 KB | just | [3,805,810](https://explorer.testnet.chain.robinhood.com/tx/0x7097d3b546bf2e3af9f3e18093845ac474c5c3475e436baa2e7916b7a1424b8f) | 3,722,270 | 2.0 s |
| 32 columns, 2^14 | 1/64 | 16 | 100 | 29 | 100.0 KB | no | | 4,005,190 | 2.8 s |
| 32 columns, 2^14, arity 16 | 1/64 | 16 | 100 | 29 | 106.3 KB | no | | 4,260,540 | 2.6 s |
| 1 column, 2^17 | 1/64 | 24 | 128 | 36 | 111.5 KB | no | | 4,467,480 | 2.4 s |
| 32 columns, 2^14 | 1/64 | 24 | 128 | 36 | 121.7 KB | no | | 4,871,440 | 5.8 s |

Arity is 8 unless noted. The joinsplit circuit is 13,567 UltraHonk gates (2^14). As an R1CS witness for a Spartan-style prover it would be roughly 2^17.

**Where the bytes go** (32 columns, 1/64, grind 24, 90.2 KB):
- Merkle siblings: 34.8 KB.
- FRI coset values: 26.4 KB.
- Opened rows: 26.6 KB.
- Header, roots, out-of-domain values and the final polynomial: 2.4 KB.

The 1-column shape spends almost nothing on rows, but more on FRI layers (50.6 KB of siblings). Every field element and hash is 32 bytes, because the field is 254 bits.

## Reading the numbers

1. **Gas follows proof size.** Verifier execution runs 1.6M–2.5M gas, below the 24 gas per byte at which the floor stops binding. Faster verifier code therefore saves almost nothing; smaller proofs save 40 gas per byte. At 0.02 gwei, 3.0M–3.8M gas is about 0.00006–0.00008 ETH per proof, similar to today.
2. **One transaction holds a 100-bit proof, not a 128-bit one,** with plain FRI. The table's 100-bit rows are 74–93 KB; the 128-bit rows are 111–122 KB.
3. **Quantum attackers count differently.** These bit counts are classical. Searching for a transcript whose challenges happen to land badly is a search problem, so a quantum attacker gets roughly a square-root speed-up on it, grinding included. Treat 100 classical bits as about 50 against a quantum attacker, and 128 as about 64.
4. **Fewer queries cost prover time and memory.** A lower rate and more grinding cut queries: 1/256 needs 20 queries instead of 29. But the prover then works on a domain of 2^25 field elements (1 GB) and took 12 s natively. Our wallet proves in the browser, where memory and threads are tighter. The prover budget, not the verifier, will set the rate.
5. **This relies on a chain setting.** It depends on `perL1CalldataByte` staying at 0. If the chain owner turns L1 data pricing on, calldata-heavy proofs get more expensive than pairing-based ones. Watch it before mainnet.

## What a full verifier adds (estimates, not measured)

- **The constraint check.**
  - Spartan-style (sumcheck): about 17 rounds of a few field elements each, about 2–3 KB and well under 0.3M gas of arithmetic.
  - AIR/Plonkish-style: the constraint polynomial at z, a few hundred field operations.
  - Either way it adds a few KB to the proof.
- **Public inputs.** These are a few words, as today.
- **Binding the proof to the pool transaction,** which today happens through public inputs. It's unchanged.

So a full 100-bit verifier for joinsplit-sized circuits should land around 3–4M gas and 80–95 KB, inside one transaction but close to the limit.

## Next steps

1. **Smaller proofs: WHIR.** Run the same harness with WHIR as the commitment scheme (multilinear, Spartan-friendly, fewer queries per bit). The goal is 128 classical bits in under 90 KB on our circuit sizes. *Measured and estimated in [WHIR.md](WHIR.md) (2026-12-18): the commitment opening alone fits (measured 60.2 KB at 100 bits and 79.7 KB at 128 bits, against FRI's 85.2 and 111.5 KB), but a full verifier is estimated at about 113 KB, so 128 bits needs the two-transaction path. Browser proving, measured: at rate 1/64 the commitment alone takes 6.6–8.2 s and about 0.7 GB single-threaded, so the recommended rate is 1/32 (3.4 s, 346 MB; 0.7 s and 366 MB on ten threads). As item 4 predicted, the prover budget sets the rate. A Solidity verifier for that commitment runs in about 1.5M gas, below the calldata floor, so proof size sets its price too (3.54–3.56M gas, confirmed on testnet). Those figures are without zero-knowledge and assume 2^17 values; [CONSTRAINTS.md](CONSTRAINTS.md) has the current design, which fits 128 bits in one transaction.*
2. **Arithmetization.** Choose Spartan over the R1CS that Noir emits, or an AIR, and measure browser proving time and memory for joinsplit, swap and order.
3. **Two-transaction fallback.** If 128 bits doesn't fit, the first transaction checks the commitments and Fiat–Shamir and stores a 32-byte transcript hash. The second verifies the queries against it. Expected overhead: about 21,000 + 50,000 gas plus storage, and a two-step relayer flow. *For WHIR the openings alone don't fit in the second transaction, so the split comes after the first round: see [WHIR.md](WHIR.md).*
4. **Stylus.** Still paused on both networks (rechecked 2026-12-11), so the verifier stays in Solidity. Stylus wouldn't change the calldata floor anyway.

## Reproduce

```bash
rust/fri-spike/run.sh                                          # proofs -> contracts/test/fixtures/fri-spike/, summary -> rust/fri-spike/results.jsonl
cd contracts && forge test --match-contract FriSpikeVerifierTest -vv
```

The testnet verifier was built with `FOUNDRY_VIA_IR=true forge build src/spikes/FriSpikeVerifier.sol` and deployed in [0xa85683b5…](https://explorer.testnet.chain.robinhood.com/tx/0xa85683b5766f04f32b1b53e02cf17a13b2f58dc6467ca3e1277e332cb47b379c) (1,286,700 gas). The default build's execution is slightly cheaper, but both hit the same floor on these proofs.
