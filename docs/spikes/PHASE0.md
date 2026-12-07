# Phase 0 spike results (2026-12-07)

All numbers below were measured in this repo, not taken from docs. The commands that produced them are listed so anyone can re-run them.

## TL;DR

| Question | Answer | Impact |
|---|---|---|
| Does a real ZK proof verify on Robinhood Chain's EVM? | **Yes, on testnet 46630 and mainnet 4663** (keyless `eth_call`, nothing broadcast) | v1 proving stack confirmed |
| …in a real transaction? | **Yes.** Verifier deployed on testnet; `verify()` tx used 3,640,462 gas all-in (§5) | First on-chain receipt for the dev log |
| Can a contract custody real Stock tokens? | **Yes.** 1 TSLA round trip, no fee taken on transfer; splits never change raw balances (§5) | Pool accounts in raw units |
| Joinsplit circuit cost | **13,567 gates**, 8,000 B proof, 9 public inputs, ~1 s native prove | Similar to Rooq's transfer circuit (13,781) |
| Verify gas | **3,493,755 on Robinhood Chain** (2,332,885 on local anvil) | ArbOS prices BN254/modexp precompiles higher. About $0.10 per proof at 0.02 gwei |
| Verifier size | 18,241 B + `ZKTranscriptLib` 6,151 B + `RelationsLib` 7,972 B | Each is under 24,576. **The two libraries must be deployed and linked** |
| ZK variant? | Yes: `-t evm` gives keccak + ZK, and bb labels it "ZK Honk solidity verifier" | `build-verifier.sh` refuses non-ZK |
| Browser proving (bb.js WASM) | **0.27–0.33 s with 10 threads**, 0.8 s with 1 thread (M5). Setup is 0.2 s once the CRS is cached, 20 s on a first visit. The deployed verifier accepts browser proofs (§7) | Proving in the browser works. Self-host the CRS; phones not measured yet |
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

## 5. Testnet deployment (Robinhood Chain testnet 46630, 2026-12-07)

Deployed by `contracts/script/DeployPhase0.s.sol`, which refuses any chain but 46630. Deployer `0x1fdA0DfaAA7a992e10df5cAd7dDB876d58249899`. Explorer: `https://explorer.testnet.chain.robinhood.com/tx/<hash>`.

| Contract | Address | Deploy gas |
|---|---|---|
| RelationsLib | `0xa59Ea1520798612906f5b868b3F17D1b41c09DB4` | 1,780,510 |
| ZKTranscriptLib | `0xC0D3E730B7F218412AdB5e251224F648001C003B` | 1,386,066 |
| JoinsplitVerifier | `0x2cc1fedF2B3f80Dcf70772Ef5A6F31A811424E0e` | 3,996,158 |
| StockCustodyProbe (spike only) | `0x51DaDE3508646D074B96e6175fB8793D3A0dcaD3` | 343,560 |

**The real proof verifies in a real transaction.** `verify()` tx `0x319841e7858a9e92b555f09a52bbb4fa00182e1c03db6f665414d9133a7de54d` (block 161,937,883) used **3,640,462 gas**, which includes the 21k base cost and about 8 KB of calldata. A tampered public input reverts with `SumcheckFailed`.

**Real testnet Stock tokens in and out of a contract** (1 TSLA, raw units):
- approve `0x3723e1fa63b56fa839608c70ad07eec9fcf2a0faa7275f50c749d14959eca062` (60,588 gas)
- deposit `0x038315c7f4060a97d895d640ef96fef105ee9a89d756479342b785203ffe9df8` (89,424 gas). Received exactly the amount sent, so no fee is taken on transfer.
- withdraw `0x70b66441c8073873216f54bab6126035abf8d262a512e701422d74fb911d88bf` (61,421 gas)

This tests custody only; it is not a private shield. The real shield and unshield need `Pool.sol` and the Poseidon2 tree.

**How the Stock token works.** From the verified implementation `0xBd14156E05c6AF28ad39aA53a2AB8eB9CDf657DA` behind testnet beacon `0x1df3ca0f…6ca5`, which differs from the mainnet beacon:
- `balanceOf` is **raw** and never changes on a split. `balanceOfUI = balanceOf × uiMultiplier / 1e18`, and a split can be **scheduled** (`newUIMultiplier` takes over at `effectiveAt`). So **the pool and its notes account in raw units, and the UI multiplies for display.** No note rewrite is needed on a split.
- `transfer`/`transferFrom` revert with `IsPaused` if the token **or the whole registry** is paused (`paused()` = token flag OR `ACCESS_CONTROLLED_REGISTRY.paused()`). They revert with `Blocked` if `from`, `to` **or `msg.sender`** is blocklisted. If the pool contract is blocklisted, every flow for that asset stops.
- `adminBurn` ignores both pause and blocklist, so the issuer can burn pool-held tokens. This confirms risk #1; the pool needs per-asset insolvency accounting.
- EIP-2612 `permit` is supported, so the shield UX can be permit + deposit in a single transaction.

## 6. Still open

- [x] Real testnet `Stock` tokens: custody round trip done and `uiMultiplier` semantics confirmed (§5).
- [x] Private shield and unshield through `Pool.sol`: done on testnet (docs/TESTNET.md).
- [ ] Find or deploy a v4 `PoolManager` on testnet.
- [x] Poseidon2 in Solidity: 21.6k gas per permutation, about 0.84M per insert + root update. Cross-language vectors are in `vectors/`. An optimised bytecode version is possible later (~12k gas).
- [x] Browser proving time: about 0.3 s with 10 threads and 0.8 s single-threaded on an M5 laptop, and the proof verifies on the deployed verifier (§7). Phones not measured yet.
- [ ] An independent cryptographer to review the ZK-hiding claim.

## 7. Browser proving (bb.js 5.3.0 WASM)

Joinsplit circuit, ZK UltraHonk (`verifierTarget: "evm"`), proved from the nargo witness in headless Chrome 158 on an Apple M5 (10 cores), with `crossOriginIsolated = true`. Spike: `circuits/spikes/browser-prove/`.

| | 1 thread | 10 threads |
|---|---|---|
| Setup, first visit (WASM + CRS download) | 20.5 s | — |
| Setup, CRS cached in IndexedDB | 0.29 s | 0.21 s |
| Prove | 0.76–0.81 s | **0.27–0.33 s** |
| Verify in the browser | 0.16 s | 0.09–0.12 s |
| Proof | 8,000 B, 9 public inputs | same |

- **On-chain check.** The deployed testnet verifier (`0xEA9Ad737…`) returned `true` for a proof made in the browser. It reverted when one public input was flipped.
- **Not measured yet:**
  - in-browser witness generation (`noir_js` execute); the spike used nargo's witness;
  - phones. Measure on real devices before promising a time in public.

**What this means for the web app:**
1. **Self-host the CRS.** bb.js fetches it from `crs.aztec-cdn.foundation` by default; the hosts are hard-coded. That shows every new user's IP to a third party, and it was nearly all of the 20 s cold start. Serve `g1`/`g2` from our own origin, for example with a fetch shim in the prover worker.
2. **Load the WASM by URL (`wasmPath`), not inlined.** A naive bundle is 8.5 MB because it inlines both the threaded and single-thread builds.
3. **Send COOP/COEP headers on the app routes only.** Without cross-origin isolation, bb.js falls back to one thread (about 0.8 s here).
4. **Prewarm.** Start the backend and load the CRS while the user is still filling in the form. Then the wait after clicking is only the proof itself.

## Reproduce

```bash
cd circuits && nargo test && ./scripts/build-verifier.sh joinsplit
cd ../contracts && forge test -vv
./script/keyless-verify.sh joinsplit https://rpc.testnet.chain.robinhood.com
cd .. && pnpm spike:xwing && pnpm --filter @shorproof/sdk test
# browser proving: build, serve with COOP/COEP, open http://localhost:8790 and run runSpike() in the console
circuits/spikes/browser-prove/build.sh && node circuits/spikes/browser-prove/serve.mjs
cd rust/stylus-hello && cargo stylus check --endpoint https://rpc.testnet.chain.robinhood.com
pnpm sync:stocks
```
