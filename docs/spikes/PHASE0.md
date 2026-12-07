# Phase 0 spike results (2026-12-07)

All numbers below were measured in this repo, not taken from docs. The commands that produced them are listed so anyone can re-run them.

## TL;DR

| Question | Answer | Impact |
|---|---|---|
| Does a real ZK proof verify on Robinhood Chain's EVM? | **Yes, on testnet 46630 and mainnet 4663** (keyless `eth_call`, nothing broadcast) | v1 proving stack confirmed |
| Joinsplit circuit cost | **13,567 gates**, 8,000 B proof, 9 public inputs, ~1 s native prove | Similar to Rooq's transfer circuit (13,781) |
| Verify gas | **3,493,755 on Robinhood Chain** (2,332,885 on local anvil) | ArbOS prices BN254/modexp precompiles higher. About $0.10 per proof at 0.02 gwei |
| Verifier size | 18,241 B + `ZKTranscriptLib` 6,151 B + `RelationsLib` 7,972 B | Each is under 24,576. **The two libraries must be deployed and linked** |
| ZK variant? | Yes: `-t evm` gives keccak + ZK, and bb labels it "ZK Honk solidity verifier" | `build-verifier.sh` refuses non-ZK |
| X-Wing note sealing | seal 1.39 ms, open 1.26 ms, **1,264 B per note**, ~20k gas calldata (~0.6% of verify) | KEM overhead is negligible |
| X-Wing trial-decrypt (scanning) | **1.44 ms per foreign note**, so 100k notes ≈ 144 s single-threaded | ⚠️ Needs the scanning mitigations below |
| Stylus | `stylusVersion()=3`, but **new activations are paused on testnet and mainnet** | ⚠️ Phase 3 STARK verifier needs a Solidity fallback |
| Stock-token registry | 205/205 verified on-chain (beacon slot + `uiMultiplier` + symbol). 32 priced via Chainlink | Q-Score reads live data |

## 1. Proving stack (Noir 1.0.0 + bb.js 5.3.0, UltraHonk ZK)

- **Version pinning.** The `bb` CLI comes from `@aztec/bb.js@5.3.0` (`pnpm exec bb` in `circuits/`). That makes CLI-generated verifiers and browser proofs exactly the same version. The native `bb` 6.1.0 GitHub release is *not* used, because npm has no stable 6.x bb.js yet.
- **Poseidon2.** Noir 1.0 moved the sponge out of stdlib into `noir-lang/poseidon` (pinned to `v0.4.0`).
- **`circuits/joinsplit`** is 2-in/2-out with depth-32 Merkle membership, unshield `public_out`, relayer `fee`, and `ext_hash` binding. `nargo info` reports 452 ACIR opcodes; `bb gates` reports 13,567.
- **Tests (`nargo test`).** All pass: the valid witness, plus five negative cases.
  - inflation is rejected at conservation;
  - a wrong spend key is rejected at membership (the npk changes, so the commitment isn't in the tree);
  - an unknown root;
  - the same note spent twice;
  - a tampered output split.
- **On-chain tests (`forge test`).** The real proof verifies. Flipping any of the 9 public inputs is rejected, and flipping proof bytes at 4 offsets is rejected.
- **Keyless chain check.** `contracts/script/keyless-verify.sh joinsplit <rpc>` runs a creation `eth_call`. Its constructor deploys both libraries at nonces 1 and 2 (pre-linked), deploys the verifier, calls `verify()`, and returns `(ok, ret, gas, size)`.

**Findings**
- Some malformed proofs burn very large gas before they revert (a tamper test used about 1B gas in total). **The relayer must `eth_call`-simulate every proof before submitting.** This was already in the design and is now mandatory.
- A state-override `eth_call` (code injected at fake addresses) **does not** reproduce a real deployment; it panicked on both anvil and the chain. Use the creation-harness method.
- Calldata per joinsplit is 8,420 B before ciphertexts.

## 2. X-Wing note encryption (`packages/sdk/src/crypto/kem.ts`)

- `@noble/post-quantum@0.7.1` `ml_kem768_x25519` **is** X-Wing (its label is X-Wing's). `keygen(seed)` is deterministic, so wallet recovery works.
- Construction: X-Wing → SHAKE256(domain ‖ ss) → ChaCha20-Poly1305 with AAD = note commitment. Seven unit tests pass: round-trip, determinism, randomized encapsulation, foreign-key miss, AAD binding, tamper in KEM and AEAD parts, truncation.
- Sizes: public key 1,216 B, KEM ciphertext 1,120 B, sealed 128-B opening 1,264 B.

**⚠️ Scanning cost.** Trial decryption costs about 1.44 ms per note, and ML-KEM decapsulation dominates. Mitigations, in priority order:
1. KEM only on transfers to **others**. Self notes use the in-circuit Poseidon2 cipher (cheap symmetric trial), and swap outputs carry no ciphertext.
2. **Contact-channel tags** (proposed). The first payment between two parties uses X-Wing and establishes a shared secret `k`. Later notes carry `tag = P2(k, counter)`, which is PQ-safe (hash-based), O(1) to check, and unlinkable to outsiders. Tags would be X-Wing-derived, *not* X25519-derived, because classical view tags are quantum-linkable.
3. Parallel scanning in web workers: 8 cores bring 100k notes to about 18 s.
4. Out-of-band receipts, where the sender passes the opening directly.

**Still TODO:** cross-check against RustCrypto `x-wing` (`rust/pq-vectors`), plus NIST ML-KEM known-answer tests in CI.

## 3. Stylus

- `cargo stylus check` builds the hello-world to 5.3 KB, then fails on **both** networks with "Stylus activations appear to be paused on this chain (activation gas charge is u64::MAX)".
- ArbWasm still reports `stylusVersion()=3` and `minInitGas=(8832, 352)`. Programs that were already activated keep running.
- **Decision:** v1 stays pure Solidity. Phase 3 (hash-based STARK/FRI verifier) targets Stylus if activations reopen, otherwise a Solidity FRI verifier. The 32M per-transaction gas limit and cheap gas make that viable.
- **Never** market Shorproof as "running on Stylus" until a program is activated.

## 4. Chain data for Q-Score

- **Canonical token list:** `GET https://api.robinhood.com/rhj/assets` (205 active). Each address is verified on-chain:
  - EIP-1967 beacon slot equals `0xe10b6f6B275de231345c20D14Ab812db62151b00`;
  - `uiMultiplier()` exists;
  - `symbol()` matches.

  Look-alike tokens are common, so a ticker alone is never trusted.
- **Prices:** Chainlink directory `feeds-robinhood-mainnet.json` (63 feeds) supplies ETH/USD, USDG/USD and per-stock feeds; the 24/7 feed is preferred. Market-hours equity feeds freeze over weekends, so equities tolerate 4 days of staleness and crypto feeds 2.
- **Explorers:** the mainnet Blockscout (`robinhoodchain.blockscout.com`) sits behind a Cloudflare challenge and can't be used server-side. The testnet Blockscout API works. Q-Score uses RPC + Multicall3 (`0xcA11…CA11`) instead.
- **Public RPC limits:** `eth_getLogs` is capped at 30k blocks without an address filter, and **state is not archived**, so historical `eth_getCode` returns empty. The chain-wide exposure dashboard needs our own indexer.
- **Sample live result:** the Uniswap v4 PoolManager (`0x8366…0951`) holds more than $62M of priced assets. Content angle: the chain-wide exposure report.

## 5. Still open (need a funded testnet key or more time)

- [ ] Shield and unshield real testnet `Stock` tokens; confirm `uiMultiplier` semantics on transfer.
- [ ] Find or deploy a v4 `PoolManager` on testnet.
- [ ] Poseidon2 in Solidity: gas per hash and per tree insert, with cross-language vectors.
- [ ] Browser proving time (bb.js WASM in a web worker, COOP/COEP).
- [ ] An independent cryptographer to review the ZK-hiding claim.

## Reproduce

```bash
cd circuits && nargo test && ./scripts/build-verifier.sh joinsplit
cd ../contracts && forge test -vv
./script/keyless-verify.sh joinsplit https://rpc.testnet.chain.robinhood.com
cd .. && pnpm spike:xwing && pnpm --filter @shorproof/sdk test
cd rust/stylus-hello && cargo stylus check --endpoint https://rpc.testnet.chain.robinhood.com
pnpm sync:stocks
```
