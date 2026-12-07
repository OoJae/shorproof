# Private swaps and agent policies (Pool v2)

Status: design, being implemented. Unaudited. Testnet first.

Pool v1 can't be upgraded, so swaps ship in a new pool (v2) with its own registry, verifiers and hatch. Notes in v1 stay withdrawable there; moving funds to v2 is a withdraw followed by a deposit, which is public (see "Migration").

## What a swap does

A swap spends up to two notes of `asset_in`, swaps `amount_in` through a Uniswap v4 pool, and creates two notes:
- a **change note** in `asset_in`, which the circuit completes;
- an **output note** in `asset_out`, whose private half (`partial`) is in the proof and which the contract completes on-chain with the real `amount_out`, exactly like a deposit.

Public: the two nullifiers, both commitments, `asset_in`, `asset_out`, `amount_in`, `amount_out`, the minimum output, the relayer fee and the route. Hidden: who swapped, the notes spent, the change amount, and every other note of the owner. Like every AMM trade, the size and direction are public. Batch orders (Pool v3, [BATCH.md](BATCH.md)) hide each order's size and side; only per-side totals of a batch are public.

### Public inputs (`circuits/swap`)

| # | Input | Checked by the contract |
|---|---|---|
| 1 | `root` | in the root history |
| 2–3 | `nullifiers[2]` | unspent; marked spent |
| 4 | `change_commitment` | appended to the tree |
| 5 | `change_hint` | `< p`; emitted in `Swapped` (see "Finding swap outputs") |
| 6 | `out_partial` | the contract computes `cm_out = P2(T_CM, out_partial, asset_out, amount_out)` and appends it |
| 7–8 | `asset_in`, `asset_out` | both listed; `asset_out` open for deposits; different |
| 9 | `amount_in` | non-zero; sent to the adapter; drawn from `asset_in`'s outflow limit |
| 10 | `min_amount_out` | `amount_out ≥ min_amount_out`, measured as the pool's balance change |
| 11 | `fee` | paid to the relayer in `asset_in`; drawn from the outflow limit |
| 12 | `route` | `keccak256(route bytes) mod p` of an allowlisted route |
| 13 | `epoch` | `block.timestamp / 1 day` |
| 14 | `ticket` | unused; marked used |
| 15 | `ext_hash` | `keccak256(abi.encode(chainid, pool, relayer, deadline)) mod p` |

The circuit is 16,046 gates (joinsplit: 14,446), so both prove in the 2^14 size class.

### Constraints
- Both inputs are notes of one key: `npk = NPK(sk)`, same `asset_in`, same `policy_hash`. Non-zero inputs are proven members of `root`; every input yields its nullifier from `nk = NK(sk)`; the two nullifiers differ.
- Conservation: `in_0 + in_1 = change + amount_in + fee`, all `u128`.
- The change note and the output partial are **owned by the same key with the same policy**. A swap never pays anyone else.
- `change_hint = change_value + P2(T_SWAP_HINT, nk, nf_0) mod p`.
- `ticket = P2(T_TICKET, nk, epoch, k)`.
- If `policy_hash ≠ 0`, the policy below holds.

### Finding swap outputs without ciphertexts
Both outputs use `rho = P2(T_SWAP_RHO, nk, nf_0, i)` (`i` = 0 change, 1 output). `nk` is secret until a hatch claim, and `nf_0` is unique, so the rhos are unpredictable to everyone else and never repeat.

`Swapped(firstLeafIndex, tokenIn, tokenOut, SwapRecord)` carries the nullifiers, both commitments, `change_hint`, the amounts, the fee and the ticket. A wallet replaying the chain in order already knows its notes' nullifiers, so:
- a swap is its own when either spent nullifier is one of its notes;
- the change value is `change_hint − P2(T_SWAP_HINT, nk, nf_0)`, and the output value is `amount_out`;
- each rebuilt note must reproduce its commitment, or it is ignored.

Restoring from the phrase works the same way. No ciphertext is published, so nothing about a swap is left for a quantum adversary to decrypt later.

**Why the hint (security review, 2026-12-07):** without it the change value could only be computed from the inputs. Anyone can create a note under the agent's key and policy (a joinsplit output or a deposit), so a misbehaving agent could swap the owner's note together with one only it knows the value of. The change would then hide behind that value: the owner could neither revoke it (a joinsplit needs the opening) nor claim it in the hatch, and the agent could hold it to ransom. The hint is a one-time pad from `nk` (which the owner derives) and the unique `nf_0`, so the owner recovers the value from public data. To anyone without `nk` it looks random. Test: `owner_recovers_change_with_unknown_agent_input` in `circuits/swap`.

**After a hatch claim**, `sk` and so `nk` are public. Then anyone can recompute every swap output's rho and the change values, which links all of that key's swap outputs, spent or not. A hatch claim reveals those notes anyway; transfer outputs to the key stay private as long as the X-Wing seed is independent of `sk`.

## Agent sub-accounts (policy notes)

An owner funds an agent by sending notes to the agent's key (`sk_A`, derived from the owner's phrase) with a non-zero policy:

```
params_hash = P2(T_PARAMS, assets[4], max_in[4], max_fee[4], routes[4], expiry_epoch, tickets_per_epoch)
policy_hash = P2(T_POLICY, owner_npk, params_hash)
```

The policy is hidden inside the note, so there is no public registry of agents and their trades aren't linkable to each other or to the owner.

In the swap circuit, a policy note can only be swapped if:
- `asset_in` and `asset_out` are both in `assets` (a zero slot is empty);
- `amount_in ≤ max_in` and `fee ≤ max_fee` for `asset_in`'s slot;
- `route` is in `routes`;
- `epoch ≤ expiry_epoch`;
- `k < tickets_per_epoch`, so the agent gets at most that many swaps per day (each ticket is a one-time nullifier);
- the outputs keep the agent's key and the same policy.

An agent **cannot** unshield, transfer, or swap into anything outside its policy. In the joinsplit circuit, a policy note can be spent only by a prover who also knows the owner's `sk` with `NPK(owner_sk) = owner_npk`. That's how the owner revokes an agent: it moves the notes out. The agent never has the owner's key.

**What a policy does not stop:**
- **Bad trades.** Within its allowed routes and caps an agent can still trade badly. It can set a low minimum output and get sandwiched, or route fees to a relayer it controls. The loss is bounded by `(max_in + max_fee) × tickets_per_epoch` per UTC day until the owner revokes, and the routes are the owner's choice. Keep caps small and routes deep.
- **The day boundary.** Epochs are calendar days (UTC), not a rolling 24 hours, so an agent can use one day's tickets just before midnight and the next day's just after: up to `2 × tickets_per_epoch` swaps inside any 24-hour window.
- **The adapter.** The bound assumes the swap adapter is honest. The adapter is trusted like a verifier and sits behind the same 14-day timelock; a malicious adapter could keep the whole input of any swap whose minimum output is zero.


Owner swaps use the same circuit with `policy_hash = 0` and a random `k`. Their tickets look like an agent's, so the chain can't tell owner and agent swaps apart.

## Contract (`Pool` v2)

- `swap(SwapTx)`: live, deadline, known root, nullifiers and ticket unused, `epoch` current, route allowlisted, `asset_out` open for deposits.
  - `amount_in + fee` comes out of `asset_in`'s outflow bucket before the proof is verified. A forged proof can move no more than an unshield could.
  - The pool sends exactly `amount_in` to the adapter. The adapter must spend all of it and return `asset_out`. The pool measures its own balance change, checks the minimum, adds `amount_out` to `asset_out`'s accounted balance (which must stay under the cap) and completes the output note.
- **Routes:** `routeAllowed[keccak256(route)]`. Removing a route applies at once; adding one waits the 2-day loosening delay. Without the allowlist, a forged proof could sell pool funds into an attacker's own thin pool with a zero minimum.
  - The guardian can also remove routes, with no cooldown (unlike `pause`, which expires). That can stop swaps until the owner re-adds the route or replaces the guardian, but it never blocks withdrawals or an owner revoking an agent. It is restrict-only, like every guardian power.
- **Adapter:** stored in the `VerifierRegistry` under `SWAP_ADAPTER`, so replacing it has the same 14-day timelock as a verifier. The v4 adapter accepts only hookless pools on its PoolManager and exact-input single-hop swaps, and reverts unless the whole input is used.
- **Hatch v2:** claims for policy notes need the owner's key, not the agent's, so an agent can't claim its sub-account's notes to its own address.
- **Fuzzed under forged proofs** (`contracts/test/SwapInvariants.t.sol`).
  - Setup: the swap and joinsplit verifiers accept anything, and a scripted adapter either behaves or misbehaves (keeps the input, re-enters, refunds part of it, pulls extra). Forged swaps and unshields are interleaved with shields, donations, route changes by the owner, the guardian and outsiders, pauses, the hatch and time jumps.
  - What must hold:
    - Every swap that lands moves balances and `accounted` by exactly the measured amounts and meets its minimum.
    - Nullifiers and tickets are spent once.
    - No swap lands while paused or hatched, past its deadline, off-epoch, or on a route that isn't allowed.
    - The allowlist changes only through `applyRoute` inside its window, or a removal by the owner or guardian.
    - `accounted` never exceeds the real balance.
    - The tree freezes at the hatch.
  - Checking the checks: each was confirmed by removing the matching check from `Pool.sol` and watching the fuzzer fail. Seven mutants, all caught.

## Quotes
A wallet sets `minAmountOut` from a quote taken right before proving: `quoteExactIn` then `minOutForSlippage` in `packages/sdk/src/quote.ts`. The quote comes from a contract with Uniswap V4Quoter's `quoteExactInputSingle`: on testnet our `V4MiniQuoter` (`contracts/src/periphery`, deployed by `DeployPoolV2`), on mainnet Uniswap's own V4Quoter. It runs the swap inside an `eth_call` and reverts with the result; a forge test checks that it matches the executed swap exactly. The RPC sees which pair and size you price, not who you are.

## Relayer (`POST /swap`)
`services/relayer` 0.2.0 relays swaps as it relays joinsplits: it parses the body strictly, checks its rules, simulates the exact `Pool.swap` call (which runs the verifier) and broadcasts only what simulated.
- **Fee:** paid in `tokenIn`, at least the relayer's minimum for that token (`/info`).
- **Epoch:** the proof's `epoch` must be today's UTC day, and the relayer refuses swaps in the last minute of a day so they can't land in the next one and revert. The wallet re-proves with a new ticket.
- **Pools:** one relayer can serve several pools (`/info.pools`, set with `RELAYER_EXTRA_POOLS`). A request names its pool with `pool`; without it, the default pool is used, so the Pool v1 wallet keeps working unchanged.
- **Trust:** the relayer sees the swap before it lands and could trade ahead of it. `minAmountOut` is bound into the proof, so that caps the cost. Wallets should set it from a fresh quote with tight slippage.

## Keys

Per (chain, pool) and derived from the recovery-phrase entropy (none from `sk`, because a hatch claim publishes `sk`), in `packages/sdk/src/account.ts`:
- the owner: `sk` (spend key) and `kemSeed` (X-Wing);
- agent `i` (a u32): `sk_A` and `kemSeed_A`. The owner derives them from the phrase to fund, watch and revoke the agent, and hands only these two to the agent.

Including the pool address means a hatch claim in one pool reveals nothing that spends in another. This closes the pre-mainnet item in [EMERGENCY.md](EMERGENCY.md). The cost is that addresses are per pool, so a new pool gives users new addresses. Addresses now carry the pool (address version 2), and wallets refuse to pay an address into a different pool.

## Testnet rollout
1. **Dry run:** `forge script script/DeployPoolV2.s.sol --rpc-url <testnet>` (no `--broadcast`). Last run: 44.4M gas, at most 0.0009 ETH.
2. **Rehearsal on a fork** (2026-12-07, passed): `anvil --fork-url <testnet> --code-size-limit 98304`, broadcast the script to the fork, turn the AMZN/AMD route on with `anvil_setStorageAt` (`routeAllowed` is slot 1068) instead of waiting two days, run a relayer against the fork, then `E2E_RPC_URL=… E2E_DEPLOYMENT=… E2E_RELAYER_URL=… pnpm --filter @shorproof/sdk e2e:swap`.
   - All five steps passed with real proofs: shield, owner swap (the quote matched the executed output exactly), fund agent 0 under a policy, agent swap (ticket 0 of 3), and owner revoke. Each wallet found its notes by syncing Pool events.
   - Gas on the fork: swaps about 4.87M, joinsplits about 4.64M.
3. **Deploy** (done 2026-12-07): Pool `0xa6b1874d36aA7C0EED8D70191f3686839336aCEA`, recorded in `deployments/testnet-pool-v2.json` and [TESTNET.md](TESTNET.md). The public relayer serves it (`deploy/vps/deploy-relayer.sh <host> --add-pool <pool>`).
4. **After 2 days**, within 7 (from 2026-12-09 14:11 UTC): `forge script script/DeployPoolV2.s.sol --sig "applyRoutes(address)" <pool> --broadcast`.
5. **Prove it live:** `E2E_RELAYER_URL=https://relay.shorproof.dev pnpm --filter @shorproof/sdk e2e:swap`.
6. **Then switch the web wallet** to v2 (per-pool keys, v2 addresses, swaps). Not before: the wallet build carries the v2 joinsplit circuit, which v1's verifier rejects. Its keys follow `KEY_SCOPE` (apps/web/src/lib/config.ts), which is built from the deployment's pool, so pointing `CURRENT_TESTNET_POOL` at v2 switches keys and addresses with it.
   - **Ready:** the swap tab, the v2 circuits (`apps/web/public/circuits/`, pinned for pool `v2`) and the relayer receipt checks are built and fork-tested ([WEB.md](WEB.md#trying-swaps-on-a-fork)).
   - **The switch:** set `CURRENT_TESTNET_POOL = POOL_V2_TESTNET` in `packages/chain/src/deployments.ts`, commit, run `deploy/vps/deploy-app.sh`. Until then the script refuses to build (the circuits are pinned for v2, the target is v1), and the app itself refuses to start on a mismatch.
   - **v1 balances:** the v2 app can't see v1 notes (other keys, other pool). v1 holds 13 notes, mostly our own test runs. Before switching, decide how remaining holders withdraw, e.g. keep the last v1 release reachable at its own hostname (a DNS change, so it needs approval).

The test pools are deliberately shallow: about 2 shares of each stock per side, full range. Anyone can move their price for almost nothing, so every swap must take `minAmountOut` from a fresh quote (`quoteExactIn`, then `minOutForSlippage`). Policy caps bound what an agent can lose. Mainnet routes must point at deep pools.

## Migration from v1
v1 notes are withdrawn from v1 (through the relayer, to a fresh address) and deposited into v2. The deposit is public, so the amounts can be matched. Splitting into round amounts and waiting helps. On testnet it doesn't matter. Before mainnet, the only pool should be the one launched.

## Testnet Uniswap v4
There's no official Uniswap v4 deployment on testnet; the PoolManagers there are third-party. We deploy our own from Uniswap's `v4-core` source and open test pools that pair two stocks, at made-up prices. On mainnet the adapter points at the real Uniswap v4 PoolManager.
