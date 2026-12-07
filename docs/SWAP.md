# Private swaps and agent policies (Pool v2)

Status: design, being implemented. Unaudited. Testnet first.

Pool v1 can't be upgraded, so swaps ship in a new pool (v2) with its own registry, verifiers and hatch. Notes in v1 stay withdrawable there; moving funds to v2 is a withdraw followed by a deposit, which is public (see "Migration").

## What a swap does

A swap spends up to two notes of `asset_in`, swaps `amount_in` through a Uniswap v4 pool, and creates two notes:
- a **change note** in `asset_in`, which the circuit completes;
- an **output note** in `asset_out`, whose private half (`partial`) is in the proof and which the contract completes on-chain with the real `amount_out`, exactly like a deposit.

Public: the two nullifiers, both commitments, `asset_in`, `asset_out`, `amount_in`, `amount_out`, the minimum output, the relayer fee and the route. Hidden: who swapped, the notes spent, the change amount, and every other note of the owner. Like every AMM trade, the size and direction are public. Batch auctions (Phase 3) are the way to hide those too.

### Public inputs (`circuits/swap`)

| # | Input | Checked by the contract |
|---|---|---|
| 1 | `root` | in the root history |
| 2–3 | `nullifiers[2]` | unspent; marked spent |
| 4 | `change_commitment` | appended to the tree |
| 5 | `out_partial` | the contract computes `cm_out = P2(T_CM, out_partial, asset_out, amount_out)` and appends it |
| 6–7 | `asset_in`, `asset_out` | both listed; `asset_out` open for deposits; different |
| 8 | `amount_in` | non-zero; sent to the adapter; drawn from `asset_in`'s outflow limit |
| 9 | `min_amount_out` | `amount_out ≥ min_amount_out`, measured as the pool's balance change |
| 10 | `fee` | paid to the relayer in `asset_in`; drawn from the outflow limit |
| 11 | `route` | `keccak256(route bytes) mod p` of an allowlisted route |
| 12 | `epoch` | `block.timestamp / 1 day` |
| 13 | `ticket` | unused; marked used |
| 14 | `ext_hash` | `keccak256(abi.encode(chainid, pool, relayer, deadline)) mod p` |

### Constraints
- Both inputs are notes of one key: `npk = NPK(sk)`, same `asset_in`, same `policy_hash`. Non-zero inputs are proven members of `root`; every input yields its nullifier from `nk = NK(sk)`; the two nullifiers differ.
- Conservation: `in_0 + in_1 = change + amount_in + fee`, all `u128`.
- The change note and the output partial are **owned by the same key with the same policy**. A swap never pays anyone else.
- `ticket = P2(T_TICKET, nk, epoch, k)`.
- If `policy_hash ≠ 0`, the policy below holds.

### Finding swap outputs without ciphertexts
The change and output notes use `rho = P2(T_SWAP_RHO, nk, nf_0, i)`. `nk` is secret until a hatch claim, and `nf_0` is unique, so the rhos are unpredictable to everyone else and never repeat. (After a hatch claim publishes `sk`, `nk` is public anyway and already links every spend, so a separate rho key would protect nothing.) A wallet replaying the chain in order already knows its notes and their nullifiers. When a `Swapped` event spends one of its nullifiers, it knows the inputs, so it recomputes the change value, reads `amount_out` from the event and derives both rhos. Restoring from the phrase works the same way. No ciphertext is published, so nothing about a swap is left for a quantum adversary to decrypt later.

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

**What a policy does not stop:** within its allowed routes and caps an agent can still trade badly. It can set a low minimum output and get sandwiched, or route fees to a relayer it controls. The loss is bounded by `(max_in + max_fee) × tickets_per_epoch` per day, and the routes are the owner's choice. Keep caps small and routes deep.

Owner swaps use the same circuit with `policy_hash = 0` and a random `k`. Their tickets look like an agent's, so the chain can't tell owner and agent swaps apart.

## Contract (`Pool` v2)

- `swap(SwapTx)`: live, deadline, known root, nullifiers and ticket unused, `epoch` current, route allowlisted, `asset_out` open for deposits.
  - `amount_in + fee` comes out of `asset_in`'s outflow bucket before the proof is verified. A forged proof can move no more than an unshield could.
  - The pool sends exactly `amount_in` to the adapter. The adapter must spend all of it and return `asset_out`. The pool measures its own balance change, checks the minimum, adds `amount_out` to `asset_out`'s accounted balance (which must stay under the cap) and completes the output note.
- **Routes:** `routeAllowed[keccak256(route)]`. Removing a route applies at once; adding one waits the 2-day loosening delay. Without the allowlist, a forged proof could sell pool funds into an attacker's own thin pool with a zero minimum.
- **Adapter:** stored in the `VerifierRegistry` under `SWAP_ADAPTER`, so replacing it has the same 14-day timelock as a verifier. The v4 adapter accepts only hookless pools on its PoolManager and exact-input single-hop swaps, and reverts unless the whole input is used.
- **Hatch v2:** claims for policy notes need the owner's key, not the agent's, so an agent can't claim its sub-account's notes to its own address.

## Keys

Per (chain, pool) and derived from the recovery-phrase entropy (none from `sk`, because a hatch claim publishes `sk`), in `packages/sdk/src/account.ts`:
- the owner: `sk` (spend key) and `kemSeed` (X-Wing);
- agent `i` (a u32): `sk_A` and `kemSeed_A`. The owner derives them from the phrase to fund, watch and revoke the agent, and hands only these two to the agent.

Including the pool address means a hatch claim in one pool reveals nothing that spends in another. This closes the pre-mainnet item in [EMERGENCY.md](EMERGENCY.md). The cost is that addresses are per pool, so a new pool gives users new addresses. Addresses now carry the pool (address version 2), and wallets refuse to pay an address into a different pool.

## Migration from v1
v1 notes are withdrawn from v1 (through the relayer, to a fresh address) and deposited into v2. The deposit is public, so the amounts can be matched. Splitting into round amounts and waiting helps. On testnet it doesn't matter. Before mainnet, the only pool should be the one launched.

## Testnet Uniswap v4
There's no official Uniswap v4 deployment on testnet; the PoolManagers there are third-party. We deploy our own from Uniswap's `v4-core` source and open test pools that pair two stocks, at made-up prices. On mainnet the adapter points at the real Uniswap v4 PoolManager.
