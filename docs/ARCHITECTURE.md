# Architecture (v1)

Legend: ✅ built · 🔜 planned. Domain tags are in `circuits/lib/src/domains.nr` (`T_AUTH` = `0x53500001` … `T_NODE` = `0x53500006`). `P2` means Poseidon2.

## Keys ✅ (`packages/sdk/src/account.ts`, `circuits/lib`)
Everything comes from a **24-word recovery phrase made in the browser** (BIP-39 wordlist and checksum). The phrase is used as 32 bytes of raw entropy, not through BIP-39's PBKDF2 seed, and keys are never derived from a wallet signature: that would tie note privacy to an ECDSA key a quantum computer can recover.

Keys are per **(chain, pool)**. `chainId` is 8 bytes big-endian, `pool` the pool's 20-byte address.

| Key | Derivation |
|---|---|
| `sk` | `SHAKE256("shorproof/v2/spend-key" ‖ chainId ‖ pool ‖ entropy, 64 bytes) mod p` |
| `auth` | `P2(T_AUTH, sk)` |
| `nk` (nullifier key) | `P2(T_NK, sk)` |
| `npk` (note public key) | `P2(T_NPK, auth)` |
| X-Wing keypair | `kemKeyPairFromSeed(SHAKE256("shorproof/v2/xwing-seed" ‖ chainId ‖ pool ‖ entropy, 32 bytes))` |
| Agent `i` (`sk_A`, X-Wing) | the same with tags `shorproof/v2/agent-spend-key` and `shorproof/v2/agent-xwing-seed`, and `i` as 4 bytes after `pool` |

**Legacy (Pool v1, testnet only):** `shorproof/v1/spend-key` and `shorproof/v1/xwing-seed` over `chainId ‖ entropy`, with no pool. The SDK selects it only for the scope `LEGACY_POOL_V1` (testnet, Pool v1's own address). Every scope names a pool, so a wallet pointed at a new pool gets that pool's keys automatically, and mainnet has no legacy scope. An `Account` carries its scope, and `encodeAddress` refuses to encode its keys for any other pool or network.

- **Rule:** every key other than the four spend keys derives from the entropy with its own domain tag, never from `sk`. Keep it that way for future keys (such as the self-note viewing key) too: a hatch claim publishes `sk` (see [EMERGENCY.md](EMERGENCY.md)).
- **Per chain and pool:** the chain id (46630 testnet, 4663 mainnet) and the pool address are in every derivation. One phrase gives unrelated keys and addresses in each pool on each network, so a hatch claim in one pool never exposes another.
- There's no ECDSA anywhere inside the pool. To spend, you prove you know `sk`.
- The same 24 words used as an Ethereum seed phrase give unrelated keys (tested), and the app warns never to type them into a wallet.

**Address:** bech32m (no length limit), HRP `tshor` on testnet and `shor` on mainnet.
- v2 payload: version byte `2` ‖ pool (20 B) ‖ `npk` (32 B) ‖ X-Wing public key (1,216 B), about 2,043 characters.
- v1 payload (Pool v1): version byte `1` ‖ `npk` ‖ X-Wing public key, about 2,011 characters.
- Decoding rejects a bad checksum, the other network's HRP, an address for a different pool, a v1 address in a v2 pool (and the reverse), and unknown versions, each with its own error. Paying an address into the wrong pool would make a note its owner's keys can't find.

**Device vault** (`vault.ts`): the browser stores the entropy only encrypted, under `localStorage["shorproof:vault:v1"]`.
- Password of at least 10 characters → scrypt (N = 2^16, r = 8, p = 1) → XChaCha20-Poly1305 with AAD `shorproof/vault/v1`.
- Opening refuses unsafe parameters (N outside 2^14…2^20, r ≠ 8, p outside 1…4), so a tampered vault can't downgrade the KDF.
- The password only protects this browser's copy; the phrase is the real backup.

## Notes ✅ (circuit, SDK and Pool)
- **Note fields:** `Note { npk, asset, value: u128, rho, policy_hash }`.
- **Commitment, in two halves:**
  - `partial = P2(T_PNOTE, npk, rho, policy_hash)` is the private half.
  - `cm = P2(T_CM, partial, asset, value)` adds the public half.
  - A shield publishes only `partial`, and the Pool completes `cm` with the real token and amount. Swaps will do the same with the output asset and amount. Publishing `npk` at shield time would link every deposit by the same owner, so it is never published.
- **Nullifier:** `nf = P2(T_NF, nk, cm, position)`. It depends on a secret, so the leaf position alone doesn't let anyone link it.
- **Tree:** Poseidon2, depth 32. Roots are computed **on-chain only** (`contracts/src/tree/PoseidonMerkleTree.sol`, eth2-deposit-contract insertion) and kept in a 1024-root history.
- **One hash, four implementations:**
  - Noir;
  - TypeScript (`packages/sdk`);
  - Solidity (generated from the same constants by `packages/sdk/scripts/gen-solidity.ts`);
  - an independent Python reference (`vectors/gen_vectors.py`).

  All four must reproduce `vectors/shorproof-v1.json`.

## Encryption
| Recipient | Scheme | Status |
|---|---|---|
| Notes to others | X-Wing encapsulate → SHAKE256 KDF → ChaCha20-Poly1305 with `cm` as AAD. 1,264 B per note. The recipient trial-decrypts and checks the opening against `cm` | ✅ `packages/sdk/src/crypto/kem.ts` |
| Self notes (change, swap outputs, agent outputs) | Poseidon2-sponge cipher keyed by the viewing key, proven in-circuit | 🔜 `circuits/lib/symenc.nr` |
| Swap outputs | `rho = H(seed, nf_0)` with a public amount, so no ciphertext is needed | 🔜 |

**Scanning cost:** 1.44 ms per foreign note. Mitigations are listed in `docs/spikes/PHASE0.md`; the main one is contact-channel tags.

## Proofs
- **Language and prover:** Noir 1.0 with ZK UltraHonk (`-t evm`).
- **Circuits:** ✅ `joinsplit` (2-in/2-out, membership, nullifiers, conservation, `ext_hash` binding the relayer, fee, recipient and deadline). 🔜 `swap`, 🔜 `agent_swap`.
- **Verifiers:** generated verifiers go behind `VerifierRegistry` (Pool v1), with a 14-day timelock.
- **Where proving runs:** ✅ in the browser (`apps/web`): noir_js computes the witness and bb.js proves in a module web worker, multithreaded under COOP/COEP. A joinsplit proves in about 0.3 s on 10 threads. The circuit, CRS slice and prover WASM are all served from our own origin; the circuit and CRS are checked against pinned hashes ([WEB.md](WEB.md)).

## Flows (`contracts/src/Pool.sol`: shield and joinsplit ✅ on testnet, see docs/TESTNET.md)
- **Shield ✅:** a public deposit of `partial` plus the amount. The contract computes `cm` on-chain, so no proof is needed. Fee-on-transfer tokens and amounts over the cap are rejected.
- **Joinsplit ✅:** covers transfer, split/merge and unshield.
  - `ext_hash = keccak(chainId, pool, recipient, relayer, deadline, ctHash) mod p` binds the proof to its recipient, fee payee, deadline and ciphertexts.
  - Nullifiers and commitments must be canonical field elements, so `nf + p` can't double-spend.
  - Delisting an asset never blocks withdrawals.
- **Swap:**
  1. nullify the inputs;
  2. `UniV4SwapAdapter` performs the swap;
  3. the contract completes a partial note on-chain.
- **Relayer ✅ (testnet)** (`services/relayer`): checks its fee policy, simulates the exact `transact`, submits from its own key, and logs only tx hashes. The fee is bound to the relayer's address in the proof's `ext_hash`.: submits every transaction, and verifies and simulates each proof locally first. An `eth_call` state-override verification is **not** valid (see PHASE0).
- **Indexer** (`services/indexer` 🔜): clients download the whole tree and never request a single path. Today the SDK syncs straight from Pool events ✅.

## Emergency layer ✅ (Pool v1: `contracts/src/Pool.sol`, `contracts/src/emergency/`; full spec in [EMERGENCY.md](EMERGENCY.md))
- **Guardian pause:** restrict-only. A pause expires by itself after at most 7 days, and a cooldown guarantees at least 7 unpaused days in any 14. The guardian can also cancel pending verifier swaps and queued loosenings.
- **Per-asset limits (in Pool):** a deposit cap on the accounted balance, and an outflow rate limit.
  - Tightening applies at once; loosening waits 2 days and must be applied within 7 days after that.
  - An exit floor keeps users able to leave whatever the owner sets: about balance / 2 days. It is based on `min(accounted, balanceOf)`, so donations can't raise it.
- **Verifiers:** behind `VerifierRegistry`, with a 14-day timelock and a 7-day execution window. Only for replacing a verifier of the same relation: changing any key, note or nullifier derivation needs a new Pool.
- **Shor Bounty canaries** (BN254 trapdoor τ, and a secp256k1 nothing-up-my-sleeve point): commit-reveal claims bound to the claimant, paid in ETH. A successful claim triggers the hatch.
- **Hatch:** can't be undone; triggered by a canary, or by the owner after 14 days' notice.
  - Claims only count notes under the checkpoint root taken at the trigger.
  - Users commit `keccak(sk, nf, recipient, salt)` for every note during a 30-day window, then reveal `sk` and the note opening. Reveals are checked with pure Poseidon2, and payouts are pro-rata.
  - A claim publishes `sk` (see "What a hatch claim reveals" in EMERGENCY.md), which is why keys are bound to the chain id and the pool.

## AI agents ✅ (testnet)
- **Policy:** `policy_hash` sits inside the note and is proven privately. A policy covers allowlists, a per-swap cap, `max_fee` and an expiry.
- **Rate limits:** epoch tickets `H(agent_nk, epoch, k)` with `k < K`.
- **What agents can do:** swap only into notes with the same owner and policy. They can never unshield or transfer.
- **MCP server** (`apps/mcp-server`, [MCP.md](MCP.md)): stdio, keys in the OS keychain, proofs made locally. Tools: `get_quote`, `private_swap`, `get_private_balance`, `get_policy`; no send or withdraw. Sales above a set size need a human "yes" through MCP elicitation.

## Q-Score ✅
- **Per address:** nonces on four chains, holdings across 205 verified stock tokens plus ETH, WETH and USDG, and Chainlink prices.
- **Labels:** **exposed** or **not observed**, never "safe".
- **Privacy:** lookups are never logged; results sit in a 5-minute in-memory cache.

## Stylus
Activations are paused on 46630 and 4663 (checked 2026-12-07). v1 is all Solidity. Phase 3's hash-based verifier targets Stylus if activations reopen, and falls back to a Solidity FRI verifier otherwise.
