# Emergency layer (Pool v1)

**UNAUDITED. Testnet only (Robinhood Chain testnet, 46630).** This page specifies the code in `contracts/src/Pool.sol`, `contracts/src/verifiers/VerifierRegistry.sol`, `contracts/src/emergency/Canaries.sol` and `contracts/src/emergency/Hatch.sol`. If this page and the code disagree, the code wins. Report the mismatch.

## Contracts and wiring
| Contract | Role |
|---|---|
| `Pool` | Shield and joinsplit. Holds the tokens. It is the single source of truth for `owner`, `guardian`, pause and hatch state. |
| `VerifierRegistry` | Verifier slots keyed by `bytes32` (`"JOINSPLIT"`, later `"SWAP"`, `"AGENT_SWAP"`). `Pool.transact` reads the `JOINSPLIT` verifier from it on every call. |
| `Canaries` | The Shor Bounty. It holds an ETH pot, and a valid claim pays the pot and triggers the hatch at once. |
| `Hatch` | Post-hatch claims checked with pure Poseidon2 (no proofs), with pro-rata payouts. |

`VerifierRegistry`, `Canaries` and `Hatch` are each constructed with the pool's address, which the deploy script predicts with CREATE. `Pool`'s constructor reverts with `BadWiring` unless:
- the three addresses are distinct;
- each contract's `pool()` is the pool being deployed;
- each contract's `ROLE()` is its own marker: `keccak256("shorproof.verifier-registry.v1")`, `keccak256("shorproof.canaries.v1")` or `keccak256("shorproof.hatch.v1")` (constants in `IPoolEmergency.sol`).

The role check matters because `Canaries` and `Hatch` both point back at the pool: without it, swapping them in the constructor arguments passed the check and left hatch claims unpayable (`test_poolRejectsSwappedCanariesAndHatch`). All four bindings are immutable.

### The registry only swaps verifiers of the same relation
A registry slot may only be replaced by a verifier for the **same relation**: the same key, note, commitment, nullifier and Merkle derivations and the same public-input layout. The immutable `Hatch` re-derives notes and nullifiers with those exact formulas, and the pool's nullifier set assumes them. Changing any derivation needs a **new Pool** (and a new Hatch), not a registry swap; otherwise hatch claims and double-spend protection silently diverge from what the circuit enforces. The registry cannot check this; it is a rule for the owner and for reviewers of a proposal during its 14 days.

## Parameters (all `constant`: nothing can change them)
| Name | Value | Where |
|---|---|---|
| `MIN_DELAY` (verifier timelock) | 14 days | Registry |
| `MAX_PAUSE` | 7 days | Pool |
| `PAUSE_COOLDOWN` | 7 days of unpaused time after a pause ends | Pool |
| `HATCH_DELAY` (governance hatch) | 14 days; then executable for `GRACE_PERIOD` (7 days) only, after which it must be scheduled again | Pool |
| `LOOSEN_DELAY` (asset limits) | 2 days | Pool |
| `GRACE_PERIOD` (window to execute a verifier proposal or apply a queued loosening after its eta) | 7 days | Registry, Pool |
| `EXIT_FLOOR_PERIOD` / `EXIT_FLOOR_BURST` | 2 days / 1 hour | Pool |
| `REVEAL_DELAY` (canary commit to reveal) | 1 hour | Canaries |
| `COMMIT_WINDOW` / `REVEAL_WINDOW` | 30 days / 30 days | Hatch |

All windows are measured in time (`block.timestamp`), not blocks. Arbitrum's forced-inclusion delay is about 24 hours, far below every user-facing window.

## Who can do what
| Action | Owner | Guardian | Anyone | Notes |
|---|---|---|---|---|
| List an asset (first time) | ✅ immediate | | | The bucket starts full |
| Tighten a limit (`shieldEnabled` off, lower `cap`, `capacity` or `refillPerSec`) | ✅ immediate | | | Clamped by the exit floor (see below) |
| Loosen a limit | ✅ queued, then `applyAssetChange` within `[eta, eta + 7 days]`, `eta` = queue time + 2 days | | | Each `setAsset` call replaces the queue. After the grace period it reverts `ChangeExpired`: queue it again (a fresh 2 days) |
| Cancel a queued loosening | ✅ | ✅ | | |
| Propose a verifier, then `execute` within `[eta, eta + 7 days]`, `eta` = proposal time + 14 days | ✅ | | | One live proposal per slot. After the grace period `execute` reverts `ProposalExpired` and the slot can be proposed again (a fresh 14 days). No changes after the hatch |
| Cancel a verifier proposal | ✅ | ✅ | | |
| `pause(d)`, `d ≤ 7 days` | | ✅ | | Needs 7 days unpaused since the last pause ended |
| `unpause()` early | ✅ | ✅ | | The cooldown runs from the moment of unpause |
| `setGuardian` | ✅ | | | The cooldown lives in pool state, so swapping guardians doesn't reset it |
| `scheduleHatch`, `cancelHatch`, `executeHatch` (within days 14–21 after scheduling) | ✅ | | | |
| Trigger the hatch immediately | | | Only via a valid canary claim | |
| Move pool funds | never | never | never | After the hatch, only `Hatch` can call `hatchPayout`, for verified claims |

### What the guardian can never do
- Loosen any limit, list an asset, or apply a queued change.
- Propose or execute a verifier.
- Schedule, cancel or execute the hatch.
- Move funds or change the owner or guardian.
- Pause for more than 7 days, extend a pause, or start a new pause within 7 days of the last one ending.

These properties are fuzzed in `contracts/test/EmergencyInvariants.t.sol` (`invariant_guardianOnlyRestricts`).

## Accounted balance and deposit cap
- **`accounted`:** each asset tracks the note-backed balance it received, packed into `AssetConfig` as a `uint112`. `shield` adds the deposited amount; every outflow (`publicOut + fee`) subtracts it, saturating at 0 (only a forged proof can take out more than was deposited). Tokens sent straight to the pool, issuer mints or upward rebases are **not** counted.
- **Cap:** `shield` reverts with `CapExceeded` if `accounted + amount > cap` (or exceeds `2^112 − 1`). The cap applies to `accounted`, not to `balanceOf`, so a donation can neither fill the cap (blocking deposits) nor count as backing.
- **Donated tokens are stranded** while the pool is live: no note backs them, so no honest proof can withdraw them. After a hatch they are part of the snapshotted balance and raise payouts toward 100%.

## Outflow rate limit
- **Bucket:** each asset has a token bucket (`capacity`, `refillPerSec`, in raw units). The outflow of a `transact` is `publicOut + fee`. If the bucket can't cover it, the call reverts with `RateLimited`; retry later. `availableOutflow(token)` shows the current budget.
- **Refill:** the bucket refills lazily. The rate in force when the bucket is next used applies to all the time since its last use, but the level can never exceed `capacity`.
- **Exit floor:** with `b = min(accounted, balanceOf(pool))`, whatever the owner configures, the effective bucket is never smaller than `ceil(b / 48)` (one hour of the floor rate), and the effective rate is never below `ceil(b / 2 days)` per second.
  - At the strictest settings, users can still withdraw about 2% of the asset's balance per hour, so about 97% can leave within 7 days of unpaused time (`test_exitFloor_wholePoolDrainsWithinAWeek`).
  - Without the floor, the owner could cut the bucket to zero immediately (tightening takes effect at once) and then use the 14-day verifier timelock while users can't leave.
  - **Why `min(accounted, balanceOf)`:** an earlier version used `balanceOf` alone, so anyone able to forge proofs could donate tokens to scale the floor and drain honest funds about 10 times faster than configured (`ExitFloorDonationTest`). `accounted` ignores donations; the `min` lowers the floor when the issuer burns or freezes the pool's tokens.
  - **Rounding up:** with plain division, at 0/0 limits the floor rounded to zero once the balance fell below 48 raw units (burst) or 172,800 raw units (rate); for a 6-decimal token that is 0.17 tokens, and those funds froze. Rounding up keeps the floor at least 1 raw unit while `b > 0`, so the last units always get out (`test_exitFloor_tinyBalanceNeverRoundsToZero`). The cost: for balances below 172,800 raw units the floor rate is 1 raw unit per second, faster than the 2-day time constant.
  - **Trade-off:** no limit can be stricter than about 2% per hour.
- **Delisting** (`shieldEnabled = false`, `cap = 0`) never blocks withdrawals.

## Hatch (irreversible)
- **Triggers:** either the owner executes a scheduled hatch (after 14 days), or a valid canary claim triggers it at once.
- **What the trigger records:** `hatchTriggeredAt = block.timestamp` and `hatchRoot = currentRoot`. Nothing ever resets either value.
- **What stops after the trigger:**
  - `shield` and `transact` revert with `HatchActive`, so the tree is frozen.
  - The registry refuses `propose` and `execute`.
  - The hatch can't be scheduled, cancelled or re-executed.
- **Claims (`Hatch`)**, where `t0` is the trigger time:
  1. **Commit window, `[t0, t0+30d)`:** call `commit(keccak256(abi.encode(sk, nf, recipient, salt)))` with a fresh random 32-byte `salt`. The earliest timestamp is kept for each commitment. Commit for **every** note you hold before the window closes; nothing can be committed later.
  2. **Reveal window, `[t0+30d, t0+60d)`:** call `reveal({sk, asset, value, rho, policyHash, position, path[32]}, recipient, salt)`. The contract:
     - checks that every field element is canonical (`< p`), that `value > 0`, and that `asset` is listed;
     - derives `auth = P2(T_AUTH, sk)`, `nk = P2(T_NK, sk)`, `npk = P2(T_NPK, auth)`, `partial = P2(T_PNOTE, npk, rho, policyHash)`, `cm = P2(T_CM, partial, asset, value)`;
     - checks the path to `hatchRoot` (node `P2(T_NODE, l, r)`, leaf level first);
     - derives `nf = P2(T_NF, nk, cm, position)` and requires `!pool.nullifierSpent(nf)`;
     - requires a commitment for `(sk, nf, recipient, salt)` made before the reveal window.

     Each `nf` gets one claim. A reveal backed by an **earlier** commitment replaces the current one.
  3. **Payout, from `t0+60d`:**
     - The first `withdraw`, or `finalize(asset)`, snapshots `asset.balanceOf(pool)` once.
     - Each claim is paid `value * min(1, snapshot / totalClaimed[asset])`, rounded down, through `Pool.hatchPayout`.
     - Anyone can trigger a payout; it always goes to the recorded recipient.
     - Tokens that reach the pool **after** `finalize(asset)` are not in the snapshot and are never paid out: they are stranded. So are rounding dust and the shares of unclaimed notes.
- **Why the commitment contains `sk`:**
  - A nullifier is not secret. It leaks through a `transact` that reverted with `HatchActive`, a relayer, or an `eth_call` to a public RPC.
  - With a commitment over `(nf, recipient, salt)` only, anyone who saw `nf` could commit first and, once the owner revealed the opening, replay it to their own recipient: the earlier commitment won (`HatchLeakedNullifierTest`).
  - With `sk` in the preimage, only someone who knew `sk` during the commit window can hold a valid commitment. Commits close before any reveal in this pool, so "earliest commitment wins" means "whoever knew the key first wins".
  - `sk`, not `nk`: a future viewing key may contain `nk`.
- **Why the reveal is `sk`, not `(auth, nk)`:**
  - Notes commit to `npk = P2(T_NPK, auth)`, and nothing on-chain ties `nk` to `auth`.
  - With `(auth, nk)`, a note's owner could reveal any `nk'`, get a fresh "unspent" nullifier, and re-claim notes they already spent (or claim one note many times).
  - Deriving both keys from `sk` is the same binding the joinsplit circuit relies on.
  - The cost of revealing `sk` is described in the next section. Keep the X-Wing seed and any future viewing key independent of `sk`, as the SDK does today.

## What a hatch claim reveals
A reveal publishes `sk`. That is more than one note:
- **History linkage.** `nk = P2(T_NK, sk)` becomes public. For every leaf, anyone can compute `P2(T_NF, nk, cm, pos)` and match it against the spent nullifiers, which links every note this key ever spent in the pool, and therefore the transactions that spent them. (Transfer outputs to the key stay private as long as the X-Wing seed is independent of `sk`, as the SDK does today. Swap outputs don't: their rho and change value derive from `nk`, so every swap output of the key becomes linkable, spent or not. See "After a hatch claim" in [SWAP.md](SWAP.md).)
- **Spending authority elsewhere.** From Pool v2 on, the SDK derives keys per (chain, pool), so a revealed `sk` spends nothing in any other pool or on the other network (see "Keys" in [ARCHITECTURE.md](ARCHITECTURE.md)). Pool v1 (testnet only) uses the older per-chain keys, so a v1 reveal would expose that phrase's notes in any other pool using the legacy derivation; the SDK only uses it for v1. This is a wallet rule, not something the contracts can enforce: a wallet that reused one `sk` across pools would bring the risk back.
- **Wallet rules:**
  - Commit for **all** notes of a phrase before revealing **any** of them.
  - With per-pool keys there is nothing to move out of other pools first. For Pool v1's legacy keys, move the phrase's notes out of every other pool that uses them before revealing.
- **Done (SDK, 2026-12-07):** keys are per pool, so a hatch reveal discloses a key that is useless anywhere else. The circuit-level alternative (a pool-specific claim key inside `npk`) wasn't needed.

## Canaries (Shor Bounty)
- **Funding:** anyone can fund the pot by sending ETH to the contract. Funding is refused once both canaries have paid.
- **Claims:** commit `keccak256(abi.encode(secret, claimant, salt))`, then reveal at least 1 hour later. A valid reveal does three things:
  - marks the canary as broken (each canary pays once);
  - triggers the hatch (this step is idempotent);
  - pays the whole pot, minus any deferred payouts, to `claimant`. If the claimant address refuses ETH, the payout is credited for `withdrawOwed(to)`.
- **Front-running:** a copier who sees the reveal in the mempool has no aged commitment, so redirecting the payout fails. Replaying the honest calldata verbatim still pays the honest claimant.

### BN254 (`claimBn254(tau, claimant, salt)`)
`tau` must be the KZG trapdoor of the SRS that `JoinsplitVerifier.sol` pairs against. The contract checks that `0 < tau < r`, then:
```
pairing( [tau]·G1 , G2 ; −G1 , [tau]_2 ) == 1        // precompiles 0x07 (ecMul) and 0x08 (pairing)
G1 = (1, 2),  −G1 = (1, q − 2)
G2     = (0x198e9393…12c2, 0x1800deef…f6ed, 0x090689d0…975b, 0x12c85ea5…7daa)   // "Fixed G2 point"
[x]_2  = (0x260e01b2…83c1, 0x0118c4d5…83b0, 0x04fc6369…5fe4, 0x22febda3…5e55)   // "G2 point from VK"
```
- **Word order:** each G2 point is written as `(x.imag, x.real, y.imag, y.real)`, the EIP-197 order. The full words are the `G2_*` and `SRS_*` constants in `Canaries.sol`.
- **Source check:** `test_bn254_srsMatchesGeneratedVerifier` checks the words against the generated verifier source.
- **Curve check:** `python3 contracts/script/canary_points.py srs` checks that both points lie on the twist and in the order-r subgroup.
- **Test SRS:** the tests use a fake SRS whose [τ]_2 is computed by `canary_points.py g2 <tau>`.

### secp256k1 (`claimSecp256k1(k, claimant, salt)`)
`P` is a nothing-up-my-sleeve point, found by try-and-increment hashing to the curve:
```
TAG = "Shorproof secp256k1 canary v1"                     (29 ASCII bytes)
for counter = 0, 1, …:  x = uint256(keccak256(TAG ‖ uint256_be32(counter))) mod p
                         stop when x³ + 7 is a square mod p;  y = its EVEN square root
counter = 0
P.x = 0x5fa50a2d5225133c04642f806f0ff3f16121961f8a68aee2569f42b70f090844
P.y = 0x36bf49484fd10845f5e9b62a03ebc41a1f62bdbd535881d83ac0d64d99030048
CANARY_ADDR = address(keccak256(P.x ‖ P.y)) = 0x8A8E4eEe0E2BCf97B1419ede4694A7bAF9d089e2
```
- **How it was derived:** `python3 contracts/script/canary_points.py secp`. The script uses only the standard library and includes its own Keccak.
- **Reproducibility:** `test_secp_canaryPointDerivation` repeats the derivation on-chain with the modexp precompile.
- **Claim check:** the contract checks that `0 < k < n`, then:
  ```
  ecrecover(bytes32(0), 27, Gx, k·Gx mod n) == CANARY_ADDR
  ```
- **Why this works:** `ecrecover` returns `r⁻¹(s·R − h·G)`. With `R = G` (Gy is even, so v = 27), `h = 0` and `s = k·Gx`, that is `k·G`.
- **Test:** `test_fuzz_secp_ecrecoverTrickIsKTimesG` compares the trick with `vm.addr(k)` for random `k`.

## Trust assumptions and known weaknesses
- **Forged notes before the trigger are indistinguishable.**
  - If BN254 soundness breaks before the hatch triggers, an attacker can insert notes of any value (up to `2^128 − 1`) under `hatchRoot`.
  - Pro-rata payouts then hand that attacker almost the whole balance.
  - The hatch only helps if it triggers before forged notes get in (canaries, guardian pause, governance), and the rate limit only bounds direct drains.
  - Using an earlier checkpoint root would exclude recent forgeries, but it would also drop honest notes created in that interval.
- **The owner is trusted for liveness, not for custody.** The owner can:
  - schedule a hatch (users then have 14 days to see it coming);
  - swap verifiers after 14 days, which means the owner could install a malicious verifier;
  - throttle withdrawals down to the exit floor.

  The guarantee against a malicious verifier is "you can leave first": a 7-day pause plus a 7-day cooldown leaves at least 7 unpaused days in every 14-day window. Owner and guardian keys are secp256k1, so they are as quantum-vulnerable as everything else (see `docs/CLAIMS.md`).
- **The shared bucket can be griefed.** Anyone can use up the outflow budget, for example by withdrawing and re-shielding repeatedly. They pay gas, but honest withdrawals are delayed.
- **Unclaimed notes are lost.** Notes nobody claims within 60 days are never paid, and their share stays in the pool.
- **The canaries are opt-in for attackers.** A capable attacker may simply stay quiet. Two independent discoverers are paid in reveal order, not commit order.
- **Hatch payouts depend on the stock-token issuer.** Issuer actions (freeze, pause, burn) can make payouts revert or under-collateralise a snapshot.
- **`accounted` can drift from the real balance.** Burns and freezes push `balanceOf` below `accounted`: the floor follows the lower value, but the cap still counts the lost amount, so deposit headroom shrinks until the owner raises the cap. Mints, rebases and donations push `balanceOf` above `accounted`; that surplus is ignored and stranded.

## Independent sources
- Token-bucket rate limiting is a standard networking technique.
- The commit-reveal pattern is standard.
- The KZG pairing check comes from Kate, Zaverucha and Goldberg (2010).
- Try-and-increment hashing to the curve follows Boneh, Lynn and Shacham (2001).
- The `ecrecover` scalar-multiplication identity follows from the ECDSA public-key recovery equation in SEC 1 §4.1.6.
- EIP-197 defines the pairing precompile encoding.
