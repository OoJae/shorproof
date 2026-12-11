# Audit package

Shorproof is a shielded-note pool on Robinhood Chain (an Arbitrum Orbit L2):
- notes are hash commitments in a depth-32 Poseidon2 tree;
- spends, swaps and batch orders are proven with Noir circuits (ZK UltraHonk, verified on-chain);
- an emergency layer bounds the damage if proofs ever become forgeable.

This file is the entry point for the two planned external audits. It covers what is in scope, how to build and test, the trust model, the invariants we rely on, and the risks we already accept.

**Commit under audit:** set at hand-off (`git rev-parse HEAD`). Nothing changes on the audited paths during the engagement.
**Deployed (testnet only, chain 46630):** Pool v1 `0x1c100B54143dAEEEc01D9EEe193f52883B09a2ad`, Pool v2 `0xa6b1874d36aA7C0EED8D70191f3686839336aCEA` (see [TESTNET.md](TESTNET.md)). Pool v3 (`BatchPool`, batch auctions) is not deployed yet. There is no mainnet deployment.

## Scope

### Audit 1: circuits (Noir 1.0.0, ~1,750 lines including in-file tests)
| File | Lines | What |
|---|---|---|
| `circuits/lib/src/{domains,keys,note,merkle,policy,order}.nr` | 263 | Domain tags, key derivation, notes and nullifiers, Merkle path, agent policy evaluation, order commitment and hint |
| `circuits/joinsplit/src/main.nr` | 251 | 2-in/2-out transfer, split/merge, unshield; owner-key path for spending agent (policy) notes |
| `circuits/swap/src/main.nr` | 424 | Private swap: inputs, change note with hint, output partial note, per-day tickets, policy checks |
| `circuits/order/src/main.nr` | 411 | Batch order: the swap circuit with side, size, limit and fee hidden in a commitment; same policy and ticket checks |
| `circuits/batch/src/main.nr` | 397 | Batch settlement, 16 slots: fill at the Pool's ratio, refund (priced or not) or skip; per-side totals |

There is one `unconstrained` function: `div_floor` in `circuits/batch`, a long division whose quotient and remainder are bit-bounded and checked (`r < d`, `x·num = q·d + r`) right after it.

Also in scope is the verifier build. `circuits/scripts/build-verifier.sh` runs on bb.js 5.3.0 and refuses any output that isn't `BaseZKHonkVerifier`. Check that `contracts/src/verifiers/generated/*.sol` match their `.sha256` and can be reproduced from the circuits.

### Audit 2: contracts (Solidity 0.8.30, ~3,200 lines excluding generated verifiers)
| File | Lines | What |
|---|---|---|
| `contracts/src/Pool.sol` | 753 | Shield, transact (joinsplit), swap, route allowlist, asset caps, outflow rate limits with exit floor, pause, hatch trigger, ownership |
| `contracts/src/BatchPool.sol` | 415 | Pool v3 = Pool plus batch auctions: escrowed orders, the clearing rule, the AMM residual trade, settlement and refunds ([BATCH.md](BATCH.md)) |
| `contracts/src/emergency/Hatch.sol` | 298 | Post-trigger claims: commit-reveal, pure-Poseidon2 note checks, pro-rata payouts |
| `contracts/src/emergency/BatchHatch.sol` | 83 | Hatch for Pool v3: also claims orders still open in escrow, from their opening |
| `contracts/src/emergency/Canaries.sol` | 190 | Shor Bounty: BN254 SRS trapdoor and secp256k1 NUMS-point canaries, commit-reveal, paid in ETH |
| `contracts/src/verifiers/VerifierRegistry.sol` | 123 | Verifier and adapter slots behind a 14-day timelock, cancellable by the guardian |
| `contracts/src/hash/Poseidon2.sol` | 751 | Poseidon2 over BN254 (`hash2`/`hash3`/`hash4`), checked against shared vectors in `vectors/` |
| `contracts/src/tree/{PoseidonMerkleTree,MerkleZeros}.sol` | 128 | Incremental tree with roots computed on-chain, root history |
| `contracts/src/adapters/UniV4SwapAdapter.sol` | 92 | Exact-input single-hop Uniswap v4 swaps, hookless static-fee pools only; reports the round-trip fee for batch clearing |
| `contracts/src/periphery/V4MiniQuoter.sol` | 78 | V4Quoter-compatible quoting (testnet; mainnet uses Uniswap's) |
| `contracts/src/gov/PQAuthorizer.sol` | 162 | Owner contract authorised by hash-based one-time signatures (WOTS w=16 + Merkle, keccak256); spec in [PQAUTH.md](PQAUTH.md). Signer: `packages/pqauth` |
| `contracts/src/interfaces/*` | 102 | |

**Out of scope:**
- the generated verifier logic (Aztec's), apart from the build check above;
- `contracts/src/spikes/` and `circuits/spikes/`;
- the Stylus crates;
- the site, Q-Score and marketing.

The off-chain code below is useful context, but not audited in this round:
- SDK: note scanning and witness builders.
- Relayer.
- Web wallet.
- MCP server.

## Build and test

```bash
pnpm install
cd circuits && ~/.nargo/bin/nargo test --workspace        # 75 tests
circuits/scripts/build-verifier.sh swap                   # then compare with contracts/src/verifiers/generated/SwapVerifier.sol.sha256 (same for joinsplit, order, batch)
cd contracts && forge test                                # 197 tests, including invariant suites and real-proof fixtures
pnpm --filter @shorproof/sdk test                         # 69 tests; cross-language Poseidon2 vectors in vectors/
```

Pinned versions are in [TOOLCHAIN.md](TOOLCHAIN.md): nargo 1.0.0, bb.js 5.3.0, Foundry 1.8.3, solc 0.8.30, EVM cancun. The chain allows 96 KB contracts (Pool v2 is about 29 KB), so `foundry.toml` sets `code_size_limit = 98304`.

## Design documents
- [ARCHITECTURE.md](ARCHITECTURE.md): keys, notes, flows.
- [SWAP.md](SWAP.md): swap circuit public inputs and constraints, agent policies, tickets, change hint, routes, adapter.
- [BATCH.md](BATCH.md): batch orders and settlement, the clearing rule, fees, the hatch path for open orders, privacy limits.
- [EMERGENCY.md](EMERGENCY.md): guardian powers, rate limits and exit floor, verifier timelock, canaries, hatch and claims.
- [CLAIMS.md](CLAIMS.md): what we do and don't claim about quantum security.

## Actors and trust

| Actor | Can | Cannot |
|---|---|---|
| Owner (secp256k1 EOA today) | List assets and loosen limits (2-day delay, 7-day grace); add routes (same delay); propose verifiers and adapters (14 days); schedule the hatch (14 days); appoint the guardian | Move user funds; skip a timelock; undo a triggered hatch |
| Guardian | Pause (at most 7 days, then a 7-day cooldown) and unpause; cancel queued asset loosenings and verifier/adapter proposals; remove routes | Loosen anything; add routes; move funds; trigger the hatch |
| Canaries contract | Trigger the hatch at once on a proven BN254 or secp256k1 break | Anything else |
| Relayer | Submit or withhold transactions; see swaps before they land (bounded by `minAmountOut`) | Change recipient, fee or deadline (bound via `ext_hash`) |
| Swap adapter (timelocked slot) | Execute the swap it is given | Take more than `amountIn` or return less than `minAmountOut`: the pool measures its own balances |
| Batch solver (anyone holding order openings) | Settle a closed batch once with a priced proof: choose fills, refunds and skips, the AMM side, `delta` and `ammOut`; earn the fees of fills and priced refunds | Fill below an order's limit; settle a slot twice; move the price outside the clearing bounds; keep an order from its owner (cancels need no solver) |
| Agent key holder | Swap policy notes within the policy: tokens, routes, per-swap cap, fee cap, tickets per UTC day, expiry. Outputs stay under the same key and policy | Unshield, transfer, or claim policy notes in the hatch |
| Stock-token issuer (outside our control) | Freeze, pause or burn the pool's tokens | Accounting assumes this. The exit floor uses `min(accounted, balance)` |

## Invariants we rely on (and where they are tested)

Commitments and nullifiers:
- A note's commitment binds owner key, asset, value, randomness and policy. A swap output is completed on-chain from the private partial and the **measured** output amount (`Pool.t.sol`, `PoolSwap.t.sol`, circuit tests).
- Nullifiers and tickets are one-time and share one spent set (`SwapInvariants.t.sol`).

Accounting:
- `accounted ≤ balance` per asset, whatever the verifier accepts (`EmergencyInvariants.t.sol`, `SwapInvariants.t.sol`).
- Outflow per asset is bounded by `max(capacity, exit floor)`. The floor ignores donations and follows issuer burns (`EmergencyInvariants.t.sol`).

Restrictions and timelocks:
- The guardian can only restrict (`invariant_guardianOnlyRestricts`).
- Loosenings, routes and verifiers land only inside `[eta, eta + GRACE_PERIOD]` (both invariant suites).

Hatch:
- Once triggered, the hatch is permanent. It freezes the tree, the verifiers and swaps (`invariant_hatchNeverUntriggered`, `invariant_hatchFreezesSwapsToo`).
- Hatch payouts are pro-rata, round down, and never exceed the balance (`HatchProRataTest` in `Hatch.t.sol`).

Batch auctions (`BatchPool.t.sol`, `BatchPoolReal.t.sol`, `circuits/batch`):
- An order settles at most once: closed slots enter the proof as 0, and `SlotClosed` rejects them again on-chain.
- Escrow doesn't move `accounted`; settlement charges the outflow bucket for `delta` and fees and adds only the proven `ammOut` under the cap.
- Fills sum to at most what the Pool holds for each side (floor division at one ratio per side).
- The owner can always take an open order back without a fee, at any time, and the hatch pays open orders.

Agents:
- Only the owner's key can move an agent's policy notes outside the policy.
- The owner can always recover an agent's change value from the public hint (`owner_recovers_change_with_unknown_agent_input`).

`SwapInvariants.t.sol` was checked by mutation: we removed seven individual checks from `Pool.sol`, and the fuzzer caught each one.

## Accepted risks and known limits

1. **Soundness is BN254.** A quantum computer, or a leaked SRS trapdoor, makes proofs forgeable.
   - Mitigations: TVL caps, outflow rate limits, the canaries, the hatch, and a public BN254 sunset date before mainnet scale.
   - Contract checks assume proofs may be forged and bound the damage. The invariant suites run with accept-everything verifiers for this reason.
2. **Admin keys are secp256k1 today.** They are mitigated by long timelocks and restrict-only guardian powers. `PQAuthorizer` (hash-based signatures) is built and in scope, but no deployed pool has handed ownership to it yet. The guardian stays an ordinary account: it can only restrict.
3. **Day boundary.** Tickets are per UTC day, so an agent can use up to `2 × tickets_per_epoch` swaps inside any 24-hour window that straddles midnight.
4. **The guardian can remove routes with no cooldown.** This is a liveness risk only: withdrawals and agent revocation never depend on routes.
5. **Agents can trade badly within policy.** Examples: a low minimum, or fees to a relayer the agent controls. The loss is bounded by `(max_in + max_fee) × tickets_per_epoch` per day until revoked.
6. **Registry slots must keep the same relation.** A replacement verifier must keep the same key, note, nullifier and Merkle derivations. The registry can't check this, and the 14-day review window is the control (EMERGENCY.md).
7. **Testnet pools are shallow.** Swaps must take `minAmountOut` from a fresh quote. Mainnet routes must point at deep pools.
8. **Batch privacy has limits** ([BATCH.md](BATCH.md), "What is public"). Per-side totals are public, so a lone order on its side reveals its size; the solver sees every opening (not the owner). Openings reach the solver sealed to its X-Wing (ML-KEM-768 + X25519) key: the relayer's `POST /order` refuses plaintext and stores openings sealed.
9. **Not yet independently checked** (open items in CLAIMS.md):
   - the ZK-hiding claim for bb.js 5.3.0's EVM flavour;
   - X-Wing interop against an independent implementation;
   - `@noble/post-quantum`, which is self-audited only.

## Questions we'd most like answered
- Can any public-input combination make the swap circuit accept a policy note outside its policy? Cases of interest:
  - padded or zero entries in the 4-slot asset and route arrays;
  - `max_in` vs `amount_in + fee`;
  - tickets with `k ≥ K`;
  - expiry vs epoch.
- Can a ticket collide with a note nullifier, or two different notes yield the same nullifier?
- Is every value that is later summed or compared range-checked (u128), with no field wrap?
- Do the partial-note formulas in the circuit and in `Pool.sol` agree exactly, including domain tags and field reduction of addresses and route ids?
- Can the adapter or the v4 unlock callback be used to re-enter, or to settle deltas so the pool's balance check passes while value leaks?
- Hatch claims:
  - Is commit-reveal sound against front-running?
  - Can the "earliest commit per nullifier wins" rule be griefed?
  - Is pro-rata rounding safe?
- PQAuthorizer:
  - Can a revealed signature be reused for any other call, at another index, after a rotation, or by re-entry?
  - Do the tweaks and checksum give the intended one-time security?
- Batch auctions:
  - Short of breaking BN254, can a malicious solver make the batch circuit pay out more than `filled` and `ammOut` allow, or fill an order below its `min_out`?
  - Is the asymmetric clearing tolerance (`E` and the round-trip allowance) safe against a solver steering value between the sides?
  - Can a cancel or an unpriced settlement be used to grief or to change the priced settlement's outcome?
  - Does `BatchHatch` rebuild order commitments exactly like `circuits/order`, and can an order claim collide with a note claim?
- Is the exit-floor arithmetic overflow-free for any `accounted < 2^112`, and does it always let note-backed funds drain within `EXIT_FLOOR_PERIOD`?
