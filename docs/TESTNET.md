# Testnet deployments (Robinhood Chain testnet, chain 46630)

Explorer: `https://explorer.testnet.chain.robinhood.com`. Deployer/owner `0x1fdA0DfaAA7a992e10df5cAd7dDB876d58249899` (testnet-only key in `.env`).

## Pool v0 (current), deployed 2026-12-07
| Contract | Address |
|---|---|
| **Pool** | `0x88142Abade2578a45Ff5dBC20FdD46F530a0af8c` (deploy block 161,944,596) |
| JoinsplitVerifier (ZK UltraHonk, 14,220 gates) | `0xEA9Ad73708257ebD00Bf2A106C76B78a093E1628` |
| RelationsLib / ZKTranscriptLib | `0xf9633B9a37F3f6E2B753E2DB24Fba81aDAc9545d` / `0x17523658EE195db7D4bAce3b3128D404Dc850f19` |

Listed assets (raw-unit cap of 1,000 shares each): the faucet's test TSLA, AMD, AMZN, NFLX and PLTR.
Deploy script: `contracts/script/DeployPool.s.sol`. It refuses any chain except 46630.

## End-to-end run: real test TSLA, real proofs
`pnpm --filter @shorproof/sdk e2e:testnet` ([script](../packages/sdk/scripts/e2e-testnet.ts)):

| Step | Tx | Gas | Notes |
|---|---|---|---|
| Shield 1 TSLA | [0x7f3e39f7…](https://explorer.testnet.chain.robinhood.com/tx/0x7f3e39f78b7602dd5cf853c22b369e40b96fa4f900b088406d823a449b7b006f) | 992,252 | Only the partial note is public; the opening is sealed to the owner with X-Wing (1,264 B) |
| Joinsplit: unshield 0.4, 0.6 stays private | [0xce79411b…](https://explorer.testnet.chain.robinhood.com/tx/0xce79411bc79f94f95820263e8ccd056934c713cd46e1f374978a2623a42fd772) | 4,620,604 | Proved locally in 835 ms |
| Joinsplit: spend the private change note | [0x268a6df8…](https://explorer.testnet.chain.robinhood.com/tx/0x268a6df8d544ebaf335335b4a01c3a6b4e2b37548505d57323e60f80e408fd0b) | 4,683,297 | That note only ever existed inside the pool |
| Sweep a leftover note from an interrupted run | [0x3575b5f2…](https://explorer.testnet.chain.robinhood.com/tx/0x3575b5f2bbb0bcce349d8e0ccbdbda3c6b5c02e2c0c036ec2b3119f837ad5402) | — | Recovered by trial decryption alone |

The wallet rebuilds the tree from `Shielded`/`Transacted` events, finds its notes by X-Wing trial decryption, and checks that its local root equals `Pool.currentRoot()` at the same block before proving.

**Cost at today's mainnet gas (~0.02 gwei, ETH ≈ $1,430):** a shield ≈ 1.0M gas ≈ $0.03. A private transfer or unshield ≈ 4.6M gas ≈ $0.13. Verification is ~3.5M of that; the Poseidon2 tree update (2 leaves + root) is ~0.9M.

## What v0 does NOT do yet (be honest about this in public)
- **No relayer.** In the run above the same EOA shielded and unshielded, so those two actions are linkable on-chain. Real unlinkability needs the relayer service (Phase 1): a third party submits the proof and is paid the `fee` bound into it.
- **No emergency layer.** There's no guardian pause, canaries, hatch or withdrawal rate limits yet; deposits are limited only by the per-asset cap.
- **Verifier is immutable in v0.** `VerifierRegistry` with its ≥14-day timelock comes later. Upgrading today means deploying a new Pool.
- **Issuer controls apply.** The Stock token's pause, blocklist and `adminBurn` can freeze or burn pool-held tokens (`docs/spikes/PHASE0.md` §5).
- **Unaudited.** Testnet only.

## Superseded (Phase 0 spike)
The verifier `0x2cc1fedF2B3f80Dcf70772Ef5A6F31A811424E0e` and `StockCustodyProbe` `0x51DaDE3508646D074B96e6175fB8793D3A0dcaD3` are from Phase 0. That verifier is for the old commitment format. Do not use them.
