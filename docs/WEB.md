# The private wallet (`apps/web`)

A static React app for Robinhood Chain testnet: create or restore a private account, shield test stock tokens, send them privately, withdraw to any address and receive. Every proof is made in the browser. There's no Shorproof backend except the optional relayer.

```bash
pnpm --filter @shorproof/web dev        # http://localhost:5173 (fetches the CRS and bb.js WASM on first run)
VITE_RELAYER_URL=http://127.0.0.1:8787 pnpm --filter @shorproof/web build
pnpm --filter @shorproof/web preview    # the build, served with the production headers (http://127.0.0.1:4173)
```

Environment (build time, all public): `VITE_RPC_URL` (default: the testnet RPC) and `VITE_RELAYER_URL` (if unset, spends can only be submitted from a connected wallet).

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
- **Submission:**
  - Default: the relayer, so your wallet never appears in the spend. Its fee and address are bound into the proof.
  - Alternative: the connected wallet, which pays gas and links itself to the spend. The app says so next to the option.
- **Checks:** before submitting, the app checks the proof's public inputs against what it meant to prove. After a spend it re-syncs and refuses a root that differs from the chain's `currentRoot`.

## In-browser proving
- **Witness:** `@noir-lang/noir_js` 1.0.0 (matching nargo 1.0.0) computes it from the private inputs.
- **Proof:** `@aztec/bb.js` 5.3.0 produces a ZK UltraHonk proof with `verifierTarget: "evm"`, inside a module web worker (`src/prover/worker.ts`).
- **Threads:** COOP/COEP make the page cross-origin isolated, so bb.js gets SharedArrayBuffer and uses up to 16 threads.
- **Measured:** setup about 0.2 s; a joinsplit proof 0.27–0.38 s on 10 threads.

Every byte the prover loads comes from our own origin:

| File | Source | Check |
|---|---|---|
| `circuits/joinsplit.json` | `scripts/sync-circuit.mjs` from `circuits/target` | bytecode sha256 pinned in `src/prover/circuits.json`, next to the deployed verifier's hash |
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

## Deploying (not live yet)
Intended setup: the static build at `app.shorproof.dev` on the same VPS as the site, with the public testnet relayer at `relay.shorproof.dev`.
- `deploy/vps/deploy-app.sh <ssh-host>` builds with `VITE_RELAYER_URL=https://relay.shorproof.dev`. It refuses to build if that URL and the RPC don't match `connect-src` in `nginx-app.conf`.
- It uploads to `/var/www/shorproof-app/releases/<sha>`, switches `current` atomically, and keeps three releases.
- Caching: hashed `assets/` and the fixed CRS are immutable; `index.html`, the circuit and the bb.js WASM are revalidated on every load.
- The config passes `nginx -t` on 1.18 and 1.27. Served through nginx 1.18 locally, the prover started cross-origin isolated on 10 threads with no console warnings.
- **Relayer:** `deploy/vps/deploy-relayer.sh <ssh-host>` ships `services/relayer/Dockerfile` as a container on `127.0.0.1:3311`.
  - The container runs read-only, without capabilities, and limited to 256 MB.
  - [nginx-relay.conf](../deploy/vps/nginx-relay.conf) sits in front of it: no access log, 64 KB bodies, and per-visitor limits of 6 relays and 60 info calls per minute (CORS preflights aren't counted). Its 429s carry CORS headers, so the app can show them.
  - First run `--init-key`: it generates the relayer key on the server (`/etc/shorproof/relayer.env`, root-only) and prints just the address to fund with testnet ETH. The key never leaves the VPS.
- Needs before going live: DNS records for `app` and `relay` (proxied by Cloudflare), both nginx sites plus certificates, and a funded relayer key.

## Known gaps
- Pool v0 only, test tokens only. Swaps and the emergency layer come with Pool v1.
- The anonymity set is tiny. Timing and amounts can still link a deposit to a withdrawal, and the app says so.
- The browser extension wallet is only used for public steps (shield, or self-submitting a spend). The private keys never touch it.
