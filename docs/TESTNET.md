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

## Indexer: scanning without asking about your notes
`services/indexer` follows the Pool's logs and serves every leaf (commitment and ciphertext) and every spent nullifier. Every client gets the same pages, so the indexer can't tell which notes are whose. It publishes data only after its rebuilt root matches `Pool.currentRoot()` at the synced block; on any mismatch it rolls back and retries.

```sh
pnpm --filter @shorproof/indexer start              # :8788, snapshot in services/indexer/.data/
pnpm --filter @shorproof/sdk balance:testnet        # scan with the e2e wallet's note keys
```

First live sync (2026-12-07): 15 leaves, 12 nullifiers, root matched the chain. The wallet scan took 118 ms, its root passed `isKnownRoot`, and it found 15 notes, all spent.

The e2e script still checks each nullifier with its own `nullifierSpent` RPC call. That tells the RPC which nullifiers are yours; wallets should use the indexer's full list instead.

**Cost at today's mainnet gas (~0.02 gwei, ETH ≈ $1,430):** a shield ≈ 1.0M gas ≈ $0.03. A private transfer or unshield ≈ 4.6M gas ≈ $0.13. Verification is ~3.5M of that; the Poseidon2 tree update (2 leaves + root) is ~0.9M.

## Relayed run: the deposit wallet never touches the spend
`services/relayer` (testnet), relayer `0x047747aC2b18D5Cf15Bf19aeFcE5FBAa9918030a`. Run it with `pnpm --filter @shorproof/relayer start`, then `E2E_RELAYER_URL=http://localhost:8787 pnpm --filter @shorproof/sdk e2e:testnet`.

| Step | Tx | Sender | Notes |
|---|---|---|---|
| Shield 1 TSLA | [0x323c0e66…](https://explorer.testnet.chain.robinhood.com/tx/0x323c0e66c364722115df15b3b837c87bc5a0fcc7483395c4f524f65207c599af) | deposit wallet | Public, like any deposit |
| Unshield 0.4 to a brand-new address | [0x666f3a55…](https://explorer.testnet.chain.robinhood.com/tx/0x666f3a55a43989c13613284807aa458df9b2cae563359967766a1ace90b8088f) | **relayer** | Fee 0.001 TSLA, bound into the proof |
| Spend the private change note | [0x800a23dd…](https://explorer.testnet.chain.robinhood.com/tx/0x800a23dd25efd676d16ed82c566c62e1a78f6e4a4e1f6008c6d912ebf76b8a07) | **relayer** | Fee 0.001 TSLA |

**What the relayer does:**
- checks its fee policy;
- **simulates the exact `transact` call** before spending gas, so a bad proof is rejected with `simulation reverted: <error>`;
- sends transactions one at a time from its own key;
- logs only transaction hashes, never IPs, bodies, recipients or nullifiers.

**Remaining linkability:**
- **Small pool, few users.** Today's anonymity set is tiny, and timing and amounts can still correlate a deposit with a withdrawal. This improves only with more users.
- **The fee is paid in the withdrawn token.** That's fine now, but the relayer then has to sell stock tokens to cover its ETH gas.

## What v0 does NOT do yet (be honest about this in public)
- **The relayer and indexer are local services.** Neither is deployed as a public endpoint yet. The indexer keeps a JSON snapshot; Postgres comes when the pool is busy enough to need it.
- **No emergency layer.** There's no guardian pause, canaries, hatch or withdrawal rate limits yet; deposits are limited only by the per-asset cap.
- **Verifier is immutable in v0.** `VerifierRegistry` with its ≥14-day timelock comes later. Upgrading today means deploying a new Pool.
- **Issuer controls apply.** The Stock token's pause, blocklist and `adminBurn` can freeze or burn pool-held tokens (`docs/spikes/PHASE0.md` §5).
- **Unaudited.** Testnet only.

## Superseded (Phase 0 spike)
The verifier `0x2cc1fedF2B3f80Dcf70772Ef5A6F31A811424E0e` and `StockCustodyProbe` `0x51DaDE3508646D074B96e6175fB8793D3A0dcaD3` are from Phase 0. That verifier is for the old commitment format. Do not use them.
