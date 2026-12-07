# PQAuthorizer: hash-based admin signatures

Pool admin powers today sit with an Ethereum account, whose secp256k1 key a quantum computer could recover from its public key. The powers are:
- listing and loosening assets and routes;
- proposing verifiers and adapters;
- scheduling the hatch;
- appointing the guardian.

Timelocks and the restrict-only guardian limit what a thief could do, but the key is still the weak point.

`PQAuthorizer` (`contracts/src/gov/PQAuthorizer.sol`) replaces that key. It is a contract that owns the Pool (and, through it, the VerifierRegistry). It makes a call only when the call carries a **one-time signature built from keccak256 alone**: no elliptic curves, nothing Shor's algorithm breaks. It changes *who* can sign, not the rules: every timelock still applies.

Status: built and tested; **not yet the owner of any deployed pool**. See [Rollout](#rollout).

## Construction

WOTS (Winternitz one-time signatures, w = 16) with XMSS-style tweaked hashing, and 2^h one-time keys under one Merkle root. All hashes are keccak256, n = 32 bytes. `‖` is byte concatenation, and integers are big-endian.

| Piece | Definition |
|---|---|
| Public seed | `pubSeed = keccak("shorproof/pqauth/pub-seed" ‖ seed)` (off-chain; stored in the contract) |
| Chain start (secret) | `x0[i][j] = keccak("shorproof/pqauth/sk" ‖ seed ‖ u32 i ‖ u8 j)`, for key `i` and chain `j` < 67 |
| Chain step | `x[s+1] = keccak(0x01 ‖ pubSeed ‖ u32 i ‖ u8 j ‖ u8 s ‖ x[s])`; the chain top is step 15 |
| Leaf | `keccak(0x02 ‖ pubSeed ‖ u32 i ‖ top[0] ‖ … ‖ top[66])` |
| Node | `keccak(0x03 ‖ pubSeed ‖ u8 level ‖ u32 position ‖ left ‖ right)`, with level 1 just above the leaves |
| Message | `keccak(abi.encode(keccak("shorproof/pqauth/v1"), chainid, authorizer, root, index, deadline, target, value, keccak(data)))` |
| Digits | The message's 64 hex nibbles (most significant first), then the checksum `Σ(15 − d)` as 3 nibbles |
| Signature | `sig[j] = x[d_j]` of chain `j`; the verifier hashes each up to step 15, rebuilds the leaf and walks the path to `root` |

**Why each piece is there:**
- **Checksum.** Hashing a revealed value forward raises a message digit, but lowers the checksum. Lowering the checksum would need an earlier chain value, which means inverting keccak.
- **Tweaks.** The public seed, key, chain and step are all hashed in, so a value from one position is useless at any other. That stops multi-target attacks across the many hashes an attacker sees.
- **Message binding.** The message commits to the chain, the contract, the current root (so a rotation voids old signatures), the key index, a deadline, and the exact call.

**Security level:** keccak256 with 256-bit outputs gives about 128 bits against a quantum attacker (Grover) and 256 classically. That holds for the one-wayness and second-preimage properties WOTS needs.

## Rules that keep one-time keys one-time

- **Each key index signs one message, ever.** Two messages under one index can leak enough chain values to forge a third. The signer (`packages/pqauth`) enforces this with a state file:
  - it advances and saves the index **before** printing a signature;
  - with `--rpc`, it also honours the on-chain `nextIndex`.
- **The contract accepts any index ≥ `nextIndex`, then sets `nextIndex = index + 1`.**
  - A used index can never run again.
  - A signature that was revealed but never landed dies once any later index executes.
- **A reverting target call reverts the whole execution.** No index is consumed, so nobody can burn the owner's signature by submitting it with too little gas. They can only carry it out as signed.
- **Rotation.** `rotateKeys(root, pubSeed, height)` can only be reached through `execute`, so it must be signed by the current tree. The new tree starts at index 0. Rotate before the last key: `pqauth` warns when fewer than 16 keys remain.
- **Losing `state.json`.** The seed alone doesn't say which indexes were handed out. Restore with `--skip` past every index that might have been signed, including ones that never landed.

## Tools

```bash
pqauth keygen --dir ~/pqauth --height 10        # 1,024 signatures; secret.json and state.json are mode 600
pqauth sign --dir ~/pqauth --authorizer 0x… --chain-id 46630 \
  --target <pool> --data $(cast calldata "setGuardian(address)" 0x…) --rpc https://rpc.testnet.chain.robinhood.com
pqauth status --dir ~/pqauth --authorizer 0x… --rpc …
```

`sign` prints `{to, data}` for `execute`. Any account or relayer can submit it, because the signature is the authorization, not the sender. Keep `secret.json` offline with `state.json`.

**Cost:** about 250k gas per action, including the target call (height 4 on a testnet fork: 253k and 214k), plus about 1k gas per tree level. At current Robinhood Chain gas prices that is a small fraction of a cent.

## Tests

`contracts/test/PQAuthorizer.t.sol`, 8 tests including a 256-run fuzz:
- **Cross-language vectors.** The contract agrees with `vectors/pqauth.json`, which `pnpm --filter @shorproof/pqauth vectors` writes.
- **Refusals:**
  - replay, and lower indexes after a higher one;
  - an expired signature;
  - any changed field (data, value, target, index);
  - any tampered signature value (fuzzed), or a tampered path;
  - a wrong path length, or an index beyond the tree.
- **Edge cases:**
  - re-entry with the same signature;
  - a reverting call consumes nothing;
  - rotation is only possible through a signature, and voids old signatures.
- **Pool handover.** The authorizer takes over Pool ownership. The old EOA owner loses every power, and timelocks still apply.

`packages/pqauth/test` covers sign and verify round trips, message binding, and the checksum.

## Rollout

Testnet, proposed:
1. After Pool v2's routes are applied (window opens 2026-12-09 14:11 UTC; that call still needs today's owner key), the founder runs `pqauth keygen` on a machine they control.
2. Deploy `PQAuthorizer(root, pubSeed, height)`.
3. `pool.transferOwnership(authorizer)`, then a signed `acceptOwnership()` through `execute`.

From then on, every owner action is a `pqauth sign` plus a submission. **This handover is not reversible without a signature from the new key**, so it waits for an explicit go-ahead.

**Not covered yet:**
- The guardian is still an ordinary account. It can only restrict (pause for at most 7 days, cancel, remove routes), so losing it costs liveness, not funds.
- Robinhood Chain itself, stock-token issuers' keys, and users' own accounts (see [CLAIMS.md](CLAIMS.md)).
