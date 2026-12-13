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
| Q-Score: quantum exposure check for any wallet | `apps/site`, `packages/qscore` | ✅ live at [shorproof.dev](https://shorproof.dev) (`/score/<address>`), reads Robinhood Chain mainnet; lookups are not logged |
| Stock-token registry (205 tokens, verified on-chain via beacon) | `packages/chain` | ✅ `pnpm sync:stocks` |
| Circuits: joinsplit (2-in/2-out, depth 32, partial notes, agent revocation), swap (in-note agent policy, daily tickets), batch order and batch settlement | `circuits/` | ✅ 75 tests; joinsplit 14,446 gates, swap 16,046, order 16,326, batch 13,935; ~0.5 s to prove in Node or the browser |
| **Shielded Pool v1**: shield, private transfer/unshield, plus the emergency layer (guardian pause, rate limits with an exit floor, verifier timelock, Shor Bounty canaries, hatch) | `contracts/src/` | ✅ **live on testnet**, independently reviewed (not audited): real TSLA shielded and withdrawn with real proofs ([docs/TESTNET.md](docs/TESTNET.md), [docs/EMERGENCY.md](docs/EMERGENCY.md)) |
| Poseidon2 in Noir, TS, Solidity and Python, checked against shared vectors | `vectors/` | ✅ |
| SDK: recovery phrase and per-pool keys, `tshor1…` addresses, encrypted vault, notes, tree, witness builders, X-Wing note sealing, note scanner, chain sync, swaps and quotes, agent credentials, batch orders and the batch solver | `packages/sdk` | ✅ 69 tests |
| Relayer: submits spends for you, so your wallet never appears in them | `services/relayer` | ✅ testnet, public at https://relay.shorproof.dev |
| Site and brand kit: 3D scroll story, Q-Score, claims, testnet log, `/brand` with downloadable assets | `apps/site` ([brand kit](https://shorproof.dev/brand)) | ✅ **live at [shorproof.dev](https://shorproof.dev)** |
| Indexer: every leaf and spent nullifier, root-checked against the chain, same data for every client | `services/indexer` | ✅ testnet: live for Pool v3 (relay.shorproof.dev/indexer-v3) and Pool v2 (relay.shorproof.dev/indexer); the wallet syncs from them, root-checked with the Pool |
| **Private wallet web app**: recovery phrase, shield, private send, withdraw, receive, private swaps and sealed batch orders; proofs made in your browser (~0.3 s) | `apps/web` | ✅ testnet, live at https://app.shorproof.dev; strict CSP, no third-party requests except the RPC, relayer and indexer. On Pool v3 with batch orders since 2026-12-13 ([docs/WEB.md](docs/WEB.md)) |
| **Private swaps + agent policies (Pool v2)**: swap circuit with in-note agent policies and daily tickets, Uniswap v4 adapter, partial notes | `circuits/swap`, `contracts/src/` | ✅ deployed on testnet; routes live 2026-12-09 after the 2-day timelock ([docs/SWAP.md](docs/SWAP.md)) |
| **Sealed-size batch auctions (Pool v3)**: orders hide side, size, limit and fee; a solver settles each 10-minute batch at one price with one proof, netting the sides and trading only the residual on Uniswap v4; free cancels; hatch exit for open orders | `circuits/{order,batch}`, `contracts/src/BatchPool.sol` | ✅ live on testnet since 2026-12-13: the public relayer runs the solver, and a batch settled end to end at one price ([docs/BATCH.md](docs/BATCH.md), [docs/TESTNET.md](docs/TESTNET.md)) |
| **PQAuthorizer**: hash-based (WOTS + Merkle, keccak256) signatures for admin actions, so the Pool's owner isn't an elliptic-curve key | `contracts/src/gov`, `packages/pqauth` | ✅ built and tested on a testnet fork; ownership handover not done yet ([docs/PQAUTH.md](docs/PQAUTH.md)) |
| **MCP server**: an AI client trades privately (quote, swap, batch orders, balance, policy); proofs made locally; agent keys limited by an on-chain policy; no send/withdraw tools | `apps/mcp-server` | ✅ testnet, on Pool v3: batch orders placed, cancelled and settled through the public relayer ([docs/MCP.md](docs/MCP.md)) |

Phase 0 results and reproduce commands are in [docs/spikes/PHASE0.md](docs/spikes/PHASE0.md).

## Quick start
```bash
pnpm install
pnpm test          # qscore + sdk unit tests
pnpm dev           # site at http://localhost:3000
pnpm --filter @shorproof/web dev   # private wallet at http://localhost:5173 (testnet)

# circuits (needs nargo 1.0.0, see docs/TOOLCHAIN.md)
cd circuits && ~/.nargo/bin/nargo test --workspace

# contracts
cd contracts && forge test
```

Copy `.env.example` to `.env`. Never commit `.env` or any key.

## Docs
- [CLAIMS](docs/CLAIMS.md): the honest claims matrix
- [ARCHITECTURE](docs/ARCHITECTURE.md): keys, notes, proofs, flows, emergency layer, agents
- [EMERGENCY](docs/EMERGENCY.md): pause, rate limits, canaries and the hatch, and what a hatch claim reveals
- [WEB](docs/WEB.md): the private wallet app, in-browser proving, its security headers
- [TESTNET](docs/TESTNET.md): deployments and every end-to-end run, with tx links
- [RELAYER](docs/RELAYER.md): what a relayer can and can't do, and how to run your own
- [TOOLCHAIN](docs/TOOLCHAIN.md): pinned versions and why
- [CLEANROOM](docs/CLEANROOM.md): independent-implementation log
- [$SHOR treasury](https://shorproof.dev/treasury): the token contract, creator-fee wallet and public ledger

## Guardrails
- Never market v1 as "quantum-safe funds".
- $SHOR never governs verifiers, canaries, guardians or caps. No profit, yield, buyback or revenue-share promises.

## License
Apache-2.0 (see [LICENSE](LICENSE) and [NOTICE](NOTICE)). The license covers the code, not the Shorproof name, logo or brand marks: forks must use their own.
