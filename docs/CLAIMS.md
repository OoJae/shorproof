# Honest claims matrix

The site's `/claims` page (`apps/site/app/claims/page.tsx`) is the source of truth. Keep this file in sync with it. Every marketing post must be consistent with this table.

| Property | v1 (now) | After Phase 3 |
|---|---|---|
| Past trades stay confidential after Q-Day (no harvest-now-decrypt-later) | **Yes, pending review.** Hash commitments, hash-based self-note encryption, and X-Wing (ML-KEM-768 + X25519) for notes sent to others. Proofs use ZK UltraHonk, which hides through random masking | Yes |
| Funds safe against a live quantum attacker | **No.** Soundness relies on BN254, which the Ethereum Foundation said on 2026-12-06 should be treated as insecure even against classical attackers ([EF post](https://blog.ethereum.org/2026/12/06/bn254-security-warning)). v1 runs on testnet only; no mainnet pool will open on BN254 proofs. Testnet mitigations: TVL caps, withdrawal rate limits, canaries, a hash-based exit hatch | Yes, with hash-based STARK proofs verified on-chain (Stylus if activations reopen, otherwise Solidity). Required before any mainnet pool |
| Spend authorization | Hash-based (knowledge of a preimage), with no ECDSA inside the pool | Hash-based |
| Admin / timelock keys | secp256k1 (vulnerable). Long timelocks; restrict-only, never seize | Hash-based signatures (WOTS+/XMSS) |
| Outside our control | Chain keys, stock-token issuer admin keys (freeze, pause, burn), and your EOA at deposit and withdrawal | Same, and disclosed |

## Approved wording for the ZK claim
> v1 uses the zero-knowledge variant of UltraHonk, whose hiding comes from random masking rather than a hardness assumption. Under the scheme's analysis (under independent review), recorded proofs reveal nothing about private inputs, even to a quantum adversary. Soundness depends on BN254, which the Ethereum Foundation now treats as insecure even against classical attackers, so v1 runs on testnet only.

## Words we never use
"quantum-proof", "quantum-safe funds", "safe forever", "guaranteed". The Q-Score test suite enforces this for Q-Score copy.

## Open items before marketing the "Yes" in row 1
- [ ] An independent cryptographer reviews the ZK-hiding claim for the exact bb.js 5.3.0 `-t evm` flavour.
- [ ] Self-note encryption (`circuits/lib/symenc.nr`) is implemented and tested. It is not built yet.
- [ ] X-Wing interop is cross-checked against an independent implementation (`rust/pq-vectors`).
