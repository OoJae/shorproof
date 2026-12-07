# Shorproof

**Private trades that outlive Q-Day.** Shorproof is private trading for stock tokens and ETH on Robinhood Chain, designed so your trade history stays confidential even after quantum computers break elliptic curves.

> Status: **in development and unaudited. Testnet only; nothing is on mainnet.** Not affiliated with Robinhood Markets, Inc.

## Why
Today's on-chain privacy encrypts notes with elliptic-curve Diffie-Hellman and leaves the ciphertext on-chain forever. Anyone can harvest it now and decrypt it once Shor's algorithm runs on real hardware. Shorproof builds the private layer only from hashes and a post-quantum KEM:
- Poseidon2 commitments and nullifiers;
- hash-preimage spend keys;
- X-Wing (ML-KEM-768 + X25519) for notes sent to others.

For exactly what v1 does and does not protect, read [docs/CLAIMS.md](docs/CLAIMS.md).

## What works today
| Piece | Path | Status |
|---|---|---|
| Q-Score: quantum exposure check for any wallet | `apps/site`, `packages/qscore` | ✅ live locally, reads Robinhood Chain mainnet |
| Stock-token registry (205 tokens, verified on-chain via beacon) | `packages/chain` | ✅ `pnpm sync:stocks` |
| Joinsplit circuit (2-in/2-out, depth 32, partial notes) | `circuits/` | ✅ 10 tests; 14,220 gates; ~1 s to prove |
| **Shielded Pool v0** (shield + private transfer/unshield) | `contracts/src/Pool.sol` | ✅ **live on testnet**: real TSLA shielded and withdrawn with real proofs ([docs/TESTNET.md](docs/TESTNET.md)) |
| Poseidon2 in Noir, TS, Solidity and Python, checked against shared vectors | `vectors/` | ✅ |
| SDK: keys, notes, tree, witness builder, X-Wing note sealing, note scanner | `packages/sdk` | ✅ 18 tests |
| Relayer: submits spends for you, so your wallet never appears in them | `services/relayer` | ✅ testnet: relayed unshield to a fresh address |
| Site and brand kit: 3D scroll story, Q-Score, claims, testnet log, `/brand` with downloadable assets | `apps/site`, [marketing/BRAND.md](marketing/BRAND.md) | ✅ builds; Docker image ready, host not chosen yet ([docs/DEPLOY.md](docs/DEPLOY.md)) |
| Indexer: every leaf and spent nullifier, root-checked against the chain, same data for every client | `services/indexer` | ✅ testnet: synced Pool v0, wallet scan matches on-chain root |
| Web app, swap, emergency layer, MCP server | — | 🔜 Phase 1–2 |

Phase 0 results and reproduce commands are in [docs/spikes/PHASE0.md](docs/spikes/PHASE0.md).

## Quick start
```bash
pnpm install
pnpm test          # qscore + sdk unit tests
pnpm dev           # site at http://localhost:3000

# circuits (needs nargo 1.0.0, see docs/TOOLCHAIN.md)
cd circuits && ~/.nargo/bin/nargo test --workspace

# contracts
cd contracts && forge test
```

Copy `.env.example` to `.env`. Never commit `.env` or any key.

## Docs
- [CLAIMS](docs/CLAIMS.md): the honest claims matrix
- [ARCHITECTURE](docs/ARCHITECTURE.md): keys, notes, proofs, flows, emergency layer, agents
- [TOOLCHAIN](docs/TOOLCHAIN.md): pinned versions and why
- [CLEANROOM](docs/CLEANROOM.md): independent-implementation log
- [marketing/](marketing/): brand, launch threads, the $SHOR launch checklist, treasury ledger, disclaimers

## Guardrails
- Never market v1 as "quantum-safe funds".
- $SHOR never governs verifiers, canaries, guardians or caps. No profit, yield, buyback or revenue-share promises.
- No mainnet deploy or token launch without the founder's explicit go-ahead. The founder signs.
