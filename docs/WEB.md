# The private wallet (`apps/web`)

A static React app for Robinhood Chain testnet: create or restore a private account, shield test stock tokens, send them privately, swap them, place sealed batch orders, withdraw to any address and receive. Every proof is made in the browser. There's no Shorproof backend except the optional relayer and indexer.

```bash
pnpm --filter @shorproof/web dev        # http://localhost:5173 (fetches the CRS and bb.js WASM on first run)
VITE_RELAYER_URL=http://127.0.0.1:8787 pnpm --filter @shorproof/web build
pnpm --filter @shorproof/web preview    # the build, served with the production headers (http://127.0.0.1:4173)
```

Environment (build time, all public):
- `VITE_RPC_URL`: default, the testnet RPC.
- `VITE_RELAYER_URL`: if unset, spends can only be submitted from a connected wallet, and swaps and orders are off.
- `VITE_INDEXER_URL`: optional. Either one URL, for the pool the build is for, or one per pool: `v3=https://relay.shorproof.dev/indexer-v3,v2=https://relay.shorproof.dev/indexer`. With one, the wallet takes every leaf and nullifier from it, checks its root with the Pool, and reads only the newest blocks over the RPC. On any failure it falls back to Pool events.
- `VITE_POOL`: a pool other than `CURRENT_TESTNET_POOL` (forks, rollout testing).

## Pools and keys
- The app runs on Pool v3 (`CURRENT_TESTNET_POOL`) since 2026-12-13, and on Pool v2 from 2026-12-09 until then.
- Keys are per pool. The same recovery phrase and password open every pool, but each pool gives different keys, a different Shorproof address and its own notes.
- A v3 build also runs on Pool v2, because v2's joinsplit and swap verifiers have the same bytecode as v3's (equal code hashes on chain, checked 2026-12-13). The balance card links to the other pool. Switching stores the choice in `localStorage` and reloads the app, which then asks to unlock again. That's how notes left on v2 can be withdrawn, sent or swapped. `src/prover/circuits.json` lists v2 under `alsoServes`, and the app refuses any pool its circuits don't serve.

## Accounts
- **Create:** the app makes a 24-word recovery phrase in the browser, asks the user to write it down, then checks three random words. The phrase is a Shorproof phrase, not a wallet seed phrase, and the app says so. Key derivation is under "Keys" in [ARCHITECTURE.md](ARCHITECTURE.md).
- **Device password:** the phrase is kept in `localStorage` only inside an encrypted vault (scrypt → XChaCha20-Poly1305). The app locks itself after 15 minutes idle.
- **Restore:** type the phrase in any browser. The app rebuilds the pool's tree from chain logs and finds your notes by trial-decrypting every note locally; it never asks a server which notes are yours.
- **Remove:** deletes the browser's copy after you type `REMOVE`. Funds stay on-chain; the phrase brings them back.

## Spending
- **Shield:** public. The connected wallet approves the exact amount, then calls `shield` with the account's `npk`; the note opening is sealed to the account's own X-Wing key.
- **Send / withdraw / merge:** a 2-in/2-out joinsplit.
  - Inputs: one note or the two largest notes of the asset. If those two can't cover the amount, the app offers a merge first.
  - Outputs: every output, including zero-value ones, is sealed with X-Wing, so a recipient count isn't visible.
  - Deadline: 30 minutes.
- **Swap (Pool v2+; the tab appears only when the pool has routes):** the swap circuit spends one or two notes of the sell asset, the Pool trades `amountIn` on Uniswap v4, and the output becomes a note only you can open (no ciphertext: its opening comes from your keys and the swap's first nullifier, see [SWAP.md](SWAP.md)).
  - Quote: `quoteExactIn` on the pool's quoter as you type, then `minOutForSlippage` (0.5%, 1% or 3%). Right before proving, the app quotes again and stops if the price is already below your minimum or the relayer's fee went up. A quote older than 30 s is refreshed.
  - Always through the relayer, with a 10-minute deadline. The proof is bound to the UTC day, so swaps pause from 3 minutes before to 1 minute after 00:00 UTC.
  - Before proving, the app checks its `extHash` against the Pool's own `swapExtHash`, so an encoding mismatch fails before anything is sent.
  - Public: the pair, `amountIn`, the output and the price (it's a Uniswap trade). Not public: which account traded.
- **Batch order (Pool v3; the Swap tab's default there):** the order circuit spends one or two notes like a swap, but the trade is a commitment. The opening (side, size, limit, fee) is sealed with X-Wing to the solver key from the relayer's `/info`, so only the solver reads it ([BATCH.md](BATCH.md)).
  - Limit: today's quote less the chosen 0.5%, 1% or 3%. The order joins the current 10-minute window, and every order in it fills at one price. If that price misses the limit, the order is refunded and the solver keeps its fee.
  - The app refuses to place an order unless the relayer runs a solver for this pool. It checks `extHash` against the Pool and the proof's public inputs against the order before sending. It accepts only a receipt from the relayer's address carrying `OrderPlaced` with this order's commitment.
  - **Your orders** (balance column) lists each order rebuilt from chain data: open (with its closing time), filled (with the amount received), refunded or cancelled. While one is open, the app syncs every 30 s to pick up the settlement.
  - **Cancel:** proves an unpriced settlement of just that slot (the batch circuit), after reading the Pool's view of the batch. The amount and the fee come back. The receipt must carry the batch's `BatchSettled` event.
- **Submission:**
  - Default: the relayer, so your wallet never appears in the spend. Its fee and address are bound into the proof.
  - Alternative: the connected wallet, which pays gas and links itself to the spend. The app says so next to the option.
- **Checks:**
  - Before submitting, the app checks the proof's public inputs against what it meant to prove.
  - After a relayed spend or swap, it only accepts a receipt sent by the relayer's address that carries a `Transacted` or `Swapped` event with this spend's nullifiers, so a relayer can't answer with some other transaction.
  - It then re-syncs and refuses a root that differs from the chain's `currentRoot`.

## In-browser proving
- **Witness:** `@noir-lang/noir_js` 1.0.0 (matching nargo 1.0.0) computes it from the private inputs.
- **Proof:** `@aztec/bb.js` 5.3.0 produces a ZK UltraHonk proof with `verifierTarget: "evm"`, inside a module web worker (`src/prover/worker.ts`).
- **Threads:** COOP/COEP make the page cross-origin isolated, so bb.js gets SharedArrayBuffer and uses up to 16 threads.
- **Measured:** setup about 0.2 s; a joinsplit proof 0.27–0.38 s, a swap proof 0.38–0.72 s, an order 0.37 s and a cancel (batch circuit) 0.27 s on 10 threads.
- **Circuits:** loaded on first use (the joinsplit at startup, the others the first time they're needed); they share one CRS and one bb.js instance.

Every byte the prover loads comes from our own origin:

| File | Source | Check |
|---|---|---|
| `circuits/{joinsplit,swap,order,batch}.json` | `scripts/sync-circuit.mjs <pool version>` from `circuits/target` | bytecode sha256 pinned in `src/prover/circuits.json`, next to the deployed verifier's hash, with the pool version they belong to (and `alsoServes`, the pools with the same verifiers). The app refuses to start on a pool they don't serve, and `deploy-app.sh` refuses to build it |
| `crs/bn254_g1_32768.dat`, `crs/bn254_g2.dat` | `scripts/fetch-crs.mjs`: the first 32,768 uncompressed G1 points (2 MB) and G2 | sha256 pinned in `src/prover/crs.json`; cross-checked against the native `~/.bb-crs` |
| `bb/barretenberg-threads.wasm.gz`, `bb/barretenberg.wasm.gz` | `scripts/sync-bb-wasm.mjs`, decoded from the lockfile-pinned bb.js | the threaded build must equal the `.wasm.gz` that bb.js ships separately |

Why not bb.js's defaults:
- **CRS:** bb.js would download about 20 MB of setup data from Aztec's CDN on a first visit, showing every new user's IP to a third party. It also only decompresses points in 4 MB blocks, hence the small uncompressed slice.
- **WASM:** bb.js embeds its WASM as `data:` URLs and `fetch()`es them, which `connect-src` blocks. A Vite plugin replaces those modules with a stub that throws, so dropping `wasmPath` fails loudly instead of silently (and the build is 8 MB smaller).

`predev` and `prebuild` run both fetch/sync scripts; they skip the download when the pinned files are already present.

## Security headers
`vite preview` and production ([deploy/vps/nginx-app.conf](../deploy/vps/nginx-app.conf)) send the same policy. Keep `contentSecurityPolicy()` in `vite.config.ts` and the nginx file in step.

```
default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self';
connect-src 'self' <rpc> <relayer>; img-src 'self' data:; style-src 'self'; font-src 'self';
manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

- Plus COOP `same-origin`, COEP `require-corp`, CORP `same-origin`, `Referrer-Policy: no-referrer`, `nosniff`, a restrictive `Permissions-Policy` and HSTS.
- The only relaxation is `'wasm-unsafe-eval'`, which WebAssembly needs. No inline scripts or styles, no eval, no third-party fonts or analytics.
- The production build was exercised under this policy: a real relayed withdrawal on testnet with zero CSP violations ([TESTNET.md](TESTNET.md)).

## Deploying (live since 2026-12-07)
The static build is served at https://app.shorproof.dev from the same VPS as the site, and the public testnet relayer at https://relay.shorproof.dev.
- `deploy/vps/deploy-app.sh <ssh-host>` builds with `VITE_RELAYER_URL=https://relay.shorproof.dev`. It refuses to build if that URL, the RPC or any indexer in `VITE_INDEXER_URL` isn't allowed by `connect-src` in `nginx-app.conf`. Deploy with `VITE_INDEXER_URL="v3=https://relay.shorproof.dev/indexer-v3,v2=https://relay.shorproof.dev/indexer"`.
- It uploads to `/var/www/shorproof-app/releases/<sha>`, switches `current` atomically, and keeps three releases.
- Caching: hashed `assets/` and the fixed CRS are immutable; `index.html`, the circuit and the bb.js WASM are revalidated on every load.
- The config passes `nginx -t` on 1.18, 1.24 (the server) and 1.27. All security headers reach the browser through Cloudflare unchanged, and Cloudflare injects no scripts.
- **Relayer:** `deploy/vps/deploy-relayer.sh <ssh-host>` ships `services/relayer/Dockerfile` as a container on `127.0.0.1:3311`.
  - The container runs read-only, without capabilities, and limited to 256 MB.
  - [nginx-relay.conf](../deploy/vps/nginx-relay.conf) sits in front of it: no access log, 64 KB bodies, and per-visitor limits of 6 relays and 60 info calls per minute (CORS preflights aren't counted). Its 429s carry CORS headers, so the app can show them.
  - First run `--init-key`: it generates the relayer key on the server (`/etc/shorproof/relayer.env`, root-only) and prints just the address to fund with testnet ETH. The key never leaves the VPS.

## Trying swaps on a fork
Until the v2 switch, swaps run against an anvil fork of testnet (no real keys involved):

```bash
anvil --fork-url https://rpc.testnet.chain.robinhood.com --code-size-limit 98304 --port 8545
cd services/relayer && env RELAYER_PRIVATE_KEY=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d \
  ROBINHOOD_TESTNET_RPC_URL=http://127.0.0.1:8545 SHORPROOF_POOL_TESTNET=0xa6b1874d36aA7C0EED8D70191f3686839336aCEA npx tsx src/server.ts
cd apps/web && VITE_POOL=v2 VITE_RPC_URL=http://127.0.0.1:8545 VITE_RELAYER_URL=http://127.0.0.1:8787 pnpm dev
# create an account, copy its address from Receive, then (opens the routes, shields 0.2 test AMD to it):
npx tsx apps/web/scripts/fork-setup.ts <tshor1… address> 0.2 AMD
```

The relayer key is anvil's public test account #1. `fork-setup.ts` opens Pool v2's routes in the fork's storage and shields from the testnet deployer address, impersonated on the fork. It refuses to run against anything but anvil.

Tested this way on 2026-12-07, with the dev server and with the production build under its CSP (zero violations):
- AMD → AMZN and AMZN → AMD;
- a swap spending two notes;
- the merge offered when three notes were needed;
- a relayed v2 withdrawal;
- a fresh restore from the phrase finding every swap output and change note.

## Known gaps
- Testnet only, test tokens only. Fund safety rests on BN254 ([CLAIMS.md](CLAIMS.md)).
- Notes on Pool v1 or earlier are not reachable from this build (their joinsplit verifier differs); a build with `VITE_POOL=v1` and the v1 circuits reaches them.
- A lone order on its side of a batch reveals its size through the batch totals; orders hide best in busy windows.
- The anonymity set is tiny. Timing and amounts can still link a deposit to a withdrawal, and the app says so.
- The browser extension wallet is only used for public steps (shield, or self-submitting a spend). The private keys never touch it.
