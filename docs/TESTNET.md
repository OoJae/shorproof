# Testnet deployments (Robinhood Chain testnet, chain 46630)

Explorer: `https://explorer.testnet.chain.robinhood.com`. Deployer/owner `0x1fdA0DfaAA7a992e10df5cAd7dDB876d58249899` (testnet-only key in `.env`).

**Verifying source on an explorer:** every contract listed here was compiled with `SPDX-License-Identifier: UNLICENSED` headers. The repo moved to Apache-2.0 headers afterwards, and that changes the metadata hash at the end of the compiled bytecode. To verify a deployed contract, use the sources from commit `9c4a33d` or earlier.

## Pool v3 (sealed-size batch auctions), deployed 2026-12-11, live 2026-12-13
v2 plus batch orders: an order hides its side, size, limit and fee, and a solver settles each 10-minute batch at one price with one proof. Spec: [BATCH.md](BATCH.md). Machine-readable record: `deployments/testnet-pool-v3.json`. It shares Pool v2's Uniswap v4 pools and quoter.

| Contract | Address |
|---|---|
| **Pool v3 (BatchPool)** | `0x438b4467F8f833673e868401a3792b98A429739E` (deploy block 163,821,086) |
| BatchHatch | `0x6CF0f744Df0dfB3515DEFe16a48e0A74cb47EDBf` |
| OrderVerifier | `0x6Ac42521013d07e72087940122393A46dAb59a9e` |
| BatchVerifier | `0x41Abd0b9Aa6d829e9c5072f8802C12364fBCb990` |

- **Routes:** AMZN/AMD and PLTR/NFLX, applied 2026-12-13 after the 2-day delay: AMZN/AMD [0x4a9a43f3…](https://explorer.testnet.chain.robinhood.com/tx/0x4a9a43f32758de017b19750d6d0c4ed8826e8069e92fbe2e7e2ef0f0418a997e), PLTR/NFLX [0xad31876a…](https://explorer.testnet.chain.robinhood.com/tx/0xad31876a6f373b9834f090edc212aa74e99dbd953ce386c2ce357cab2e168a56).
- **Relayer and solver:** from 2026-12-13, https://relay.shorproof.dev runs 0.3.0. It serves v1 (its default pool), v2 and v3, and runs the batch solver for v3. The solver's X-Wing key is in `/info`, and nginx forwards `/order` and `/cancel`.
- **Wallet, MCP server and indexer:** on v3 since 2026-12-13 (below). Keys are per pool, so notes on v2 stay on v2; the wallet links to Pool v2 to reach them, and the MCP server takes `"pool": "v2"`.

### End-to-end on v3: a batch through the public relayer (2026-12-13)
A fresh owner key placed two opposite orders and one more, cancelled that third order, and let the public solver settle the batch. Every proof was made on a laptop, and every order and the cancel went through the public relayer.

| Step | Tx | Gas | Notes |
|---|---|---|---|
| Shield 0.3 AMD (deployer) | [0x2e65bbf2…](https://explorer.testnet.chain.robinhood.com/tx/0x2e65bbf2ef22c930f61f3d3613eda2f9e530a4541c157cb583986cc5aafad183) | 984,611 | |
| Shield 0.3 AMZN (deployer) | [0xe7c20a77…](https://explorer.testnet.chain.robinhood.com/tx/0xe7c20a7788d200d24c9313ec59e7eb7c7d2db6bf78860cb59607906751d6b1d2) | 991,290 | |
| Order 0.15 AMD → AMZN | [0xa32a712c…](https://explorer.testnet.chain.robinhood.com/tx/0xa32a712c852f9a88222f113bac76897dfe6a31e978b1431d7b03ed9e19fb7e28) | 4,574,158 | limit 0.129574 AMZN; proved in 275 ms |
| Order 0.1 AMZN → AMD | [0x6cc4ac49…](https://explorer.testnet.chain.robinhood.com/tx/0x6cc4ac49917962ae06d327e6ad1b05ece08d7d11ae4a8d86eaa06bac854af8b4) | 4,619,692 | limit 0.101033 AMD |
| Order 0.1 AMD → AMZN | [0x611aeae6…](https://explorer.testnet.chain.robinhood.com/tx/0x611aeae62a439ef39a2f7fc6c7a7ad1246373c6a8b0a71db1f7acc32c404c436) | 4,557,180 | cancelled below |
| Cancel the 0.1 AMD order | [0x87c2a922…](https://explorer.testnet.chain.robinhood.com/tx/0x87c2a922278151f2cd551f44f5542152ff68ef7dcb736e9cea7b18f3b9186c59) | 4,554,032 | 0.1 AMD and its 0.001 fee came back; a second cancel was refused. Proved in 317 ms |
| **Settlement by the public solver** | [0xe8a19634…](https://explorer.testnet.chain.robinhood.com/tx/0xe8a196345b5e5db9e88868263f4bd93cb218aa85ed07ab87bfdab95d1f8b7218) | 4,871,711 | batch `db2a771dd036` cleared at **0.912660 AMZN per AMD** |

- **Fills:** 0.15 AMD → 0.136898952020604908 AMZN and 0.1 AMZN → 0.109569867253200908 AMD. Both are above their limits and at one price: each side's rate is the other's inverse, to the last digit.
- **Balances:** the owner's private balance ends at 0.258569867253200908 AMD and 0.335898952020604908 AMZN, exactly 0.3 minus each order and its 0.001 solver fee, plus the fill.
- **How it ran:** `E2E_RELAYER_URL=https://relay.shorproof.dev pnpm --filter @shorproof/mcp-server e2e:batch:testnet` drives the MCP server's own Trader on Pool v3 (then an explicit deployment; v3 is the server's default since the same day). The scripted run stopped twice on its own checks, and both are fixed in the script.
  1. The RPC confirmed the AMZN shield before its logs were readable, so the first balance check missed that note.
  2. The script expected one approval prompt, but approval counts amount plus fee, so the 0.1 orders (0.101 with the fee) were over its 0.1 limit too.

  The cancel and the settlement were finished on the same orders with the same Trader code.

### The wallet on v3: an order and a cancel proved in the browser (2026-12-13)
The local dev build of `apps/web` (the same code as the live app) ran headless Chromium against testnet, the public relayer and the v3 indexer. It restored the e2e owner above from its phrase, then synced from the indexer: 8 leaves, the three earlier orders with their fills and the cancel, and the same balances. It placed an order from the Swap tab and cancelled it from **Your orders**.

| Step | Tx | Gas | Notes |
|---|---|---|---|
| Order 0.01 AMD → AMZN | [0x523e1483…](https://explorer.testnet.chain.robinhood.com/tx/0x523e1483677e86f89324258fbff9f3a70a4451d6f5606d57a120d5d1da32e588) | 4,574,138 | limit 0.00887 AMZN, solver fee 0.001 AMD; order circuit proved in the browser in 0.37 s on 10 threads |
| Cancel it | [0x4f4c5efc…](https://explorer.testnet.chain.robinhood.com/tx/0x4f4c5efc8a42c1af3054ff4115868b4356e7637f8a863d3e976a6f811e025bd7) | 4,549,758 | batch circuit proved in the browser in 0.27 s; 0.011 AMD came back |

No console errors. The relayer and indexer only allow https://app.shorproof.dev as a CORS origin, so the test browser fetched their responses and added a localhost header; nothing on the servers changed.

## Pool v2 (private swaps; the wallet's pool 2026-12-09 to 2026-12-13), deployed 2026-12-07
v1 plus private swaps through Uniswap v4: swap circuit and verifier, `UniV4SwapAdapter`, route allowlist, agent policy notes with epoch tickets, and per-pool keys. Spec: [SWAP.md](SWAP.md). Machine-readable record: `deployments/testnet-pool-v2.json`.

| Contract | Address |
|---|---|
| **Pool** | `0xa6b1874d36aA7C0EED8D70191f3686839336aCEA` (deploy block 162,175,850) |
| VerifierRegistry | `0x853D82cfd3c97F90B21E2B7822300AEFEc3c5659` |
| JoinsplitVerifier (new circuit) | `0x3c63A9e9a021B9329fb644FA9f60a20a9dC29C85` |
| SwapVerifier | `0xBcD4C05A2c932Bb6db5Afc3D23F15Df2365Dc762` |
| UniV4SwapAdapter | `0x006c722c92afEEA4551f5dcBE41B1c5679eb898D` |
| Canaries | `0xAfb23444950319594295033E1caC45A181AC992F` |
| Hatch | `0x2971Bcc1c0DF80d41EDA4E1a8baC59ECA90095B3` |
| Uniswap v4 PoolManager (ours: testnet has no canonical one) | `0x0360a2FB588875fB9BB80d8B5eb008837CFf4756` |
| V4MiniQuoter | `0x00ddD022f8D01A28359F932b65e3d7c1Cd540372` |

- **Routes:** AMZN/AMD and PLTR/NFLX v4 pools (0.3% fee, full range, about 2 shares per side). Applied on 2026-12-09 after the 2-day delay: AMZN/AMD [0x9b4250ef…](https://explorer.testnet.chain.robinhood.com/tx/0x9b4250ef6f532d5e6302e57eed0d948110f771ae00a7c9156d78fe37d0b961e0), PLTR/NFLX [0x7d89f3f0…](https://explorer.testnet.chain.robinhood.com/tx/0x7d89f3f045f5eda965b94f6e5e672ecc2ebf30e3f383ecebed880a4ed17c0b65) (51,372 gas each).
- **Deploy:** 30 transactions, 0.00036 testnet ETH, first tx `0x416035639180a467f8204fcb07e4a338abb8818d40873b68f0f71837b29804c9`. Script `contracts/script/DeployPoolV2.s.sol`; broadcast log in `contracts/broadcast/`.
- **Relayer:** https://relay.shorproof.dev (0.2.0 until 2026-12-13, then 0.3.0) serves v1 by default and v2 (and, since 2026-12-13, v3) when a request names it. Its nginx site forwarded only `/relay` until 2026-12-09, so the first swap attempt got a 404 from nginx (after shielding 0.2 AMD, [0xfc2b630f…](https://explorer.testnet.chain.robinhood.com/tx/0xfc2b630f89f65995a5cc3c5356b7d543e462d10bf2c28bf56bb35701908e5ef2)). `/swap` is forwarded now, under the same 6-a-minute limit.
- **Wallet:** switched to v2 on 2026-12-09, after the run below. Wallet keys are per pool, so v1 notes stay on v1.

### End-to-end on v2: private swaps and an agent (2026-12-09)
`E2E_RELAYER_URL=https://relay.shorproof.dev pnpm --filter @shorproof/sdk e2e:swap`. Every spend went through the public relayer; proofs were made on a laptop. After each step the wallets re-synced from Pool events and found their new notes themselves.

| Step | Tx | Sender | Gas | Notes |
|---|---|---|---|---|
| Shield 0.2 AMD | [0x6e33c015…](https://explorer.testnet.chain.robinhood.com/tx/0x6e33c0150f648095ef199bad52db606d1f513fe0c2afc93054d462c0c3e12a78) | deposit wallet | 974,149 | |
| Owner swap 0.05 AMD → 0.04864 AMZN | [0x523b9161…](https://explorer.testnet.chain.robinhood.com/tx/0x523b916171b90b5749b168d392b0d943fe040f7a1454959b3d842575a345a57c) | **public relayer** | 4,871,229 | Minimum from a fresh quote with 1% slippage (got exactly the quote). Proved in 1,265 ms. Proof verification: 3,502,449 gas (72%), measured with `cast run` |
| Fund agent 0 with 0.05 AMD under a policy | [0x5a182563…](https://explorer.testnet.chain.robinhood.com/tx/0x5a182563351c65157083656f9608107b4933aacfb51d9be2827edbfc0a9bc77f) | **public relayer** | 4,644,176 | Policy: AMD/AMZN on this route, ≤ 0.02 per swap, fee ≤ 0.002, 3 swaps a day, 7 days. Proved in 1,145 ms |
| Agent swap 0.02 AMD → 0.01880 AMZN | [0x07ee8dfb…](https://explorer.testnet.chain.robinhood.com/tx/0x07ee8dfbdad95e3f4961ab73da9ac6b8d8296402ecffbc38e63bb5bb3ce8a051) | **public relayer** | 4,860,833 | Proved with the agent's key and the policy only (ticket 0 of 3). Proved in 1,243 ms |
| Owner revokes the agent's 0.029 AMD | [0x11504af5…](https://explorer.testnet.chain.robinhood.com/tx/0x11504af5a76fe6e4376587d6cc7fa78fa6b877537b30206113ad54cb6c748c67) | **public relayer** | 4,644,090 | Moves the agent's change back to a plain owner note. Proved in 1,105 ms |

At the testnet's 0.01 gwei, a private swap costs about 0.0000487 ETH of gas.

## Pool v1 (the wallet's pool until 2026-12-09), deployed 2026-12-07
v0 plus the emergency layer: guardian pause, per-asset outflow limits with an exit floor, `VerifierRegistry`, Shor Bounty canaries and the hatch. Spec: [EMERGENCY.md](EMERGENCY.md).

| Contract | Address |
|---|---|
| **Pool** | `0x1c100B54143dAEEEc01D9EEe193f52883B09a2ad` (deploy block 162,108,871) |
| VerifierRegistry | `0xDf291d6Fd0e70e4783d5f7b2bc951d179021781B` |
| JoinsplitVerifier (same circuit as v0) | `0xfc4DdA534f9a2aDF5eCe8919C00c377E6deFc11d` |
| Canaries | `0x558f04399b70c9CAed1300856b0bFD1180D14863` |
| Hatch | `0x143d933773BBCE57b1b91B12e66C07e7E1357009` |
| RelationsLib / ZKTranscriptLib | reused from v0 (below) |

- **Owner and guardian:** both are the testnet deployer.
- **Listed assets:** the same five test stocks. Each has a deposit cap of 1,000 shares and an outflow bucket of 250 shares refilling 250 shares a day.
- **Deploy:** 11 transactions, 14.7M gas in total. The script was `contracts/script/DeployPool.s.sol` (as of commit 84b938e; now retired in favour of `DeployPoolV2.s.sol`); its broadcast log is in `contracts/broadcast/`.

### Public endpoints (live 2026-12-07)
- **Wallet:** https://app.shorproof.dev (static build of `apps/web`, [WEB.md](WEB.md)).
- **Relayer:** https://relay.shorproof.dev, sending from `0xC2A951A22Fdf75b954D24FA69c3a8A658bA0fc62`.
  - Its key was generated on the server and never left it. It was funded with 0.002 testnet ETH (a relayed spend costs about 0.0001 ETH of gas), so it needs topping up now and then.
  - It takes a minimum fee of 0.001 of the withdrawn token on every asset, so nobody can make it relay for free.
  - Accepts browser requests only from `https://app.shorproof.dev`; nginx limits each visitor to 6 relays a minute.
- Updates: `deploy/vps/deploy-app.sh` and `deploy/vps/deploy-relayer.sh`.

### End-to-end on v1
| Step | Tx | Sender | Gas | Notes |
|---|---|---|---|---|
| Shield 1 TSLA (`e2e:testnet`) | [0x33891df3…](https://explorer.testnet.chain.robinhood.com/tx/0x33891df3f7f03ddb8d5a5dc536f00ccb5ac5bb6b65cbf29c851c5c0dd80a3736) | deposit wallet | 984,567 | |
| Unshield 0.4 to a fresh address | [0xfc8496b5…](https://explorer.testnet.chain.robinhood.com/tx/0xfc8496b526f159965c6c189b3c46db116bc16a1e8b5bd2b6ff789d8a6ee5f206) | **relayer** | 4,695,561 | Draws on the outflow bucket |
| Spend the private change note | [0x1dae2622…](https://explorer.testnet.chain.robinhood.com/tx/0x1dae262270048513a96f0b9c33f979a3e94594b380bd4ac5b480d5c63e2200d7) | **relayer** | 4,697,155 | |
| Shield 0.5 TSLA to a web-app account | [0xe6b1c944…](https://explorer.testnet.chain.robinhood.com/tx/0xe6b1c9446d00ffa57d1a56c3bcdef63a94c907363601a8d9b70fb2b061aae265) | deposit wallet | 971,337 | Address from the chain-bound key derivation |
| Shield 1 AMD (`E2E_TOKEN=<AMD> E2E_RELAYER_URL=https://relay.shorproof.dev e2e:testnet`) | [0x0bc84508…](https://explorer.testnet.chain.robinhood.com/tx/0x0bc84508301ca526ece1c32a71548dbd99ed583f07e39852cd3336aeddced8b6) | deposit wallet | 952,288 | |
| Unshield 0.4 AMD to a fresh address through the **public** relayer | [0x385a6596…](https://explorer.testnet.chain.robinhood.com/tx/0x385a65964c2d6090dfc1599cb25bd434ab5540f75a4a4b9b8da77f9aee9c0a0b) | **public relayer** | 4,697,458 | Fee 0.001 AMD; proved in 795 ms |
| Spend the private change note | [0xbdcc3f56…](https://explorer.testnet.chain.robinhood.com/tx/0xbdcc3f5644bd0e9ac6ccfeca31437aa25a0c847f9e1ea3d95d282218bb9effa7) | **public relayer** | 4,682,120 | Proved in 543 ms |
| Withdraw 0.2 TSLA in the web app | [0xa1c3b3ec…](https://explorer.testnet.chain.robinhood.com/tx/0xa1c3b3ec19c847c388e32e5c40b18dc262177c9a3b2ef8badefe92083eae40e9) | **relayer** | 4,743,081 | Proved in the browser in 0.35 s. Afterwards the pool's accounted balance equals its token balance (0.299) |

Compared with v0, a v1 spend costs about 1% more gas (one extra storage read and write for the outflow bucket and accounted balance).

## Pool v0 (superseded by v1), deployed 2026-12-07
| Contract | Address |
|---|---|
| **Pool** | `0x88142Abade2578a45Ff5dBC20FdD46F530a0af8c` (deploy block 161,944,596) |
| JoinsplitVerifier (ZK UltraHonk, 14,220 gates) | `0xEA9Ad73708257ebD00Bf2A106C76B78a093E1628` |
| RelationsLib / ZKTranscriptLib | `0xf9633B9a37F3f6E2B753E2DB24Fba81aDAc9545d` / `0x17523658EE195db7D4bAce3b3128D404Dc850f19` |

Listed assets (raw-unit cap of 1,000 shares each): the faucet's test TSLA, AMD, AMZN, NFLX and PLTR.
Deploy script: `contracts/script/DeployPool.s.sol` at commit 84b938e (retired; Pool v2 uses `DeployPoolV2.s.sol`). It refused any chain except 46630.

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

**What it serves.** `GET /info`, `/leaves?from=&limit=` (500 a page), `/nullifiers?from=&limit=` (5,000 a page) and `/health`. Leaves use the SDK's `LeafWire` format, which `syncFromIndexer` reads:

| Pool | Events followed | Leaves |
|---|---|---|
| v0, v1 | `Shielded`, `Transacted` | commitment + ciphertext |
| v2 | also `Swapped` | both swap leaves carry the swap record (`swap`), no ciphertext |
| v3 | also `OrderPlaced`, `BatchSettled` | an order's change leaf carries the order record (`order`); each settlement output carries its slot and the batch ratios (`settle`) |

The mapping is the same as `syncFromChain` in the SDK. It reads all of a pool's event types with one `eth_getLogs` per 25,000 blocks. Tests in `services/indexer/test` run the indexer and `syncFromIndexer` against `syncFromChain` on the same synthetic logs, for v2 and for the BatchPoolReal v3 scenario, and require the same notes, orders, spends and priced batches.

**Config** (environment, `services/indexer/src/config.ts`). `INDEXER_POOL` picks the pool; the default is the wallet's pool (v3). The build knows v0–v3 by address, with their versions and deploy blocks. For any other pool, set `INDEXER_POOL_VERSION` (v0–v3; v3 adds the batch events) and `INDEXER_DEPLOY_BLOCK`. `INDEXER_ALLOWED_ORIGIN` sets the CORS origin (default `*`). Also `INDEXER_RPC_URL`, `INDEXER_PORT`, `INDEXER_DATA_DIR`, `INDEXER_CONFIRMATIONS` (8) and `INDEXER_POLL_MS`.

**Docker.** `services/indexer/Dockerfile` (same pattern as the relayer's) runs as a non-root user and holds no secret. It writes its snapshot to `/data`. For Pool v2 the env file needs only `INDEXER_POOL=0xa6b1874d36aA7C0EED8D70191f3686839336aCEA` and `INDEXER_ALLOWED_ORIGIN=https://app.shorproof.dev`.

**Deployed** (2026-12-11) at https://relay.shorproof.dev/indexer/ for Pool v2: try [`/info`](https://relay.shorproof.dev/indexer/info). `deploy/vps/deploy-indexer.sh <ssh-host>` builds the image, creates the env file on first run, and starts a read-only container with a 256 MB memory cap. nginx strips the `/indexer` prefix and allows 120 requests a minute per client (`deploy/vps/nginx-relay.conf`). The live wallet at https://app.shorproof.dev is built with `VITE_INDEXER_URL=https://relay.shorproof.dev/indexer`. A fresh wallet synced through it gets the same 10 leaves and 8 nullifiers as the chain, and the Pool's `isKnownRoot` accepts the root.

**Pool v3 instance** (2026-12-13) at https://relay.shorproof.dev/indexer-v3/ ([`/info`](https://relay.shorproof.dev/indexer-v3/info)): `deploy/vps/deploy-indexer.sh <ssh-host> v3` runs a second container, `shorproof-indexer-v3` on 127.0.0.1:3313, with its own env file and volume; nginx shares the rate limit. It follows `OrderPlaced` and `BatchSettled` too. First sync: 8 leaves and 6 nullifiers. The e2e owner's view through it (three orders with their fills and the cancel, five unspent notes) is identical to a full chain scan. The live wallet is built with `VITE_INDEXER_URL="v3=https://relay.shorproof.dev/indexer-v3,v2=https://relay.shorproof.dev/indexer"`, so each pool syncs from its own indexer.

**Wallet.** With `VITE_INDEXER_URL` set, `apps/web` does this on every sync:
1. Takes every new leaf and the full nullifier list from the indexer. No RPC is asked about the wallet's own nullifiers.
2. Checks the rebuilt root with `Pool.isKnownRoot` over the RPC.
3. Reads the blocks the indexer hasn't published yet from Pool events. That step also checks the root against `Pool.currentRoot()`.

If the indexer fails, serves another pool, or its root doesn't check out, the wallet drops what it took from it and reads Pool events from the deploy block. It says so in the step text and under the balance. Without `VITE_INDEXER_URL`, it reads Pool events only, as before.

The indexer can still withhold data. Then a note is missed, or a spent note looks unspent and its proof reverts. It can't make a wallet accept a wrong tree.

The e2e script still checks each nullifier with its own `nullifierSpent` RPC call. That tells the RPC which nullifiers are yours; wallets use the full list instead.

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

## Web app run: proofs made in the browser
`apps/web` against Pool v0 with the local relayer, before key derivation was bound to the chain id ([WEB.md](WEB.md)). Every proof below was generated in Chrome by the app's web worker (10 threads), not by a script. Test accounts were created or restored from 24-word phrases in the app.

| Step | Tx | Sender | Gas | Notes |
|---|---|---|---|---|
| Shield 2 TSLA to account A's `tshor1…` address | [0x25a93bd6…](https://explorer.testnet.chain.robinhood.com/tx/0x25a93bd641f895e86e48dde2ea76bba521ac9289e4fd0dc296218575dc293cdd) | deposit wallet | 1,056,876 | `pnpm --filter @shorproof/sdk shield:to <address> 2 TSLA` |
| Withdraw 0.5 TSLA to a fresh address | [0xcc6fd241…](https://explorer.testnet.chain.robinhood.com/tx/0xcc6fd2419a4285105bca02164d3f414848549e9bff532afda03a0c6d1bd438f1) | **relayer** | 4,656,942 | Proved in 0.34 s; fee 0.001 TSLA |
| Private send 0.25 TSLA from A to account B | [0xaab6450d…](https://explorer.testnet.chain.robinhood.com/tx/0xaab6450dbf85a71f251bce94e99cf2f07cb7f2bcfe20928260f66d70c24b00e2) | **relayer** | 4,644,692 | Proved in 0.28 s. B restored its phrase in a fresh browser and found the note by scanning locally |
| Shield 0.5 TSLA to account C | [0x37a7113c…](https://explorer.testnet.chain.robinhood.com/tx/0x37a7113ca651f3e57f88926babdfb843fbd38fc4cc6fb48c6e4e98f794c5f824) | deposit wallet | 931,615 | |
| Withdraw 0.1 TSLA from C to a fresh address, **under the production CSP** | [0xe9c24cec…](https://explorer.testnet.chain.robinhood.com/tx/0xe9c24cec3e6e754df5e34b0d0d80e6fced992c8100cdf731e720e11b98aa60c8) | **relayer** | 4,658,893 | Proved in 0.38 s. Production build served with the production headers; no CSP violations, and no requests except our origin, the RPC and the relayer |

## What v1 does NOT do yet
- **No private swaps on v1.** Shield, private send and withdraw only. Swaps are in Pool v2 (above).
- **One relayer, and we run it.** It sees the sender's IP address (as does Cloudflare in front of it) and the withdrawal it submits, but not which deposit is being spent. With few users, timing and amounts can still link deposits to withdrawals.
- **One indexer per pool, and we run them.** If it is down or wrong, the wallet falls back to reading Pool events itself. The indexer keeps a JSON snapshot; Postgres comes when the pool is busy enough to need it.
- **Admin keys are secp256k1.** The owner and guardian are one testnet EOA. Hash-based admin signatures (`PQAuthorizer`) come later.
- **The hatch only helps if it triggers first.** Once BN254 is broken, forged notes could be claimed against the hatch root, so the canaries and the guardian have to fire before that happens ([EMERGENCY.md](EMERGENCY.md)).
- **A hatch claim publishes the claimant's spend key.** On v1 that key is per chain (legacy derivation). From v2 on, wallets derive keys per (chain, pool), so a claim exposes no key used anywhere else.
- **Issuer controls apply.** The Stock token's pause, blocklist and `adminBurn` can freeze or burn pool-held tokens (`docs/spikes/PHASE0.md` §5).
- **Unaudited.** Testnet only.

## Superseded (Phase 0 spike)
The verifier `0x2cc1fedF2B3f80Dcf70772Ef5A6F31A811424E0e` and `StockCustodyProbe` `0x51DaDE3508646D074B96e6175fB8793D3A0dcaD3` are from Phase 0. That verifier is for the old commitment format. Do not use them.
