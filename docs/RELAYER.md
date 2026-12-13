# Run your own relayer (testnet)

A relayer submits your private spends from its own address and pays the gas. Your ordinary wallet therefore never appears in them. We run a public one at https://relay.shorproof.dev, but you don't have to trust it. This page covers what a relayer can and can't do, and how to run `services/relayer` yourself.

This build is **testnet-only** (Robinhood Chain testnet, chain id 46630). It refuses to start with any other chain id.

## What a relayer can and can't do

Every spend's proof binds the relayer's address, its fee, a deadline and every output (recipient, amounts and, for swaps, the minimum output). So a relayer **can't**:
- change where your funds go or how much moves;
- raise its fee;
- give the spend to another sender.

It **can**:
- refuse or delay your spend (until the deadline you set passes);
- see the IP address and the time of your request, which is why ours logs only transaction hashes (`access_log off` in nginx, no request bodies);
- for batch orders (Pool v3) only, read the order: openings are sealed to the solver's X-Wing key, so the solver learns side, size, limit and fee, but not whose order it is ([BATCH.md](BATCH.md)).

**Running your own is not automatically more private.** Every transaction your relayer sends comes from its address. If only you use it, anyone can group your spends by that address, and the ETH that funds it shows where it came from. The public relayer sends everyone's spends from one address. Run your own when you'd rather not trust any operator with your IP and timing, and don't fund it from an address you shield from.

## What you need

- Docker, or Node 26 and pnpm 11 to run from source.
- A key that holds a little testnet ETH. A spend costs about 4.7M gas, about 0.00005 ETH at today's 0.01 gwei. The relayer refuses new work below `RELAYER_MIN_ETH_WEI` (0.0002 ETH by default).

## Run it

### From source

```sh
pnpm install
RELAYER_PRIVATE_KEY=0x… \
SHORPROOF_POOL_TESTNET=0xa6b1874d36aA7C0EED8D70191f3686839336aCEA \
pnpm --filter @shorproof/relayer start          # listens on :8787
curl -s localhost:8787/info
```

If a repo-root `.env` exists, the server loads it too. Never commit it.

### With Docker

The image holds no key. Settings come from an env file at run time.

```sh
docker build -f services/relayer/Dockerfile -t shorproof-relayer .

# A fresh key, made offline; only the address is printed.
umask 077
docker run --rm --network none shorproof-relayer node -e \
  'import("viem/accounts").then(({generatePrivateKey:g,privateKeyToAddress:a})=>{const k=g();console.error(a(k));console.log("RELAYER_PRIVATE_KEY="+k)})' \
  > relayer.env
cat >> relayer.env <<'EOF'
SHORPROOF_POOL_TESTNET=0xa6b1874d36aA7C0EED8D70191f3686839336aCEA
RELAYER_ALLOWED_ORIGIN=http://localhost:5173
EOF

docker run -d --name shorproof-relayer --restart unless-stopped \
  --env-file relayer.env -p 127.0.0.1:8787:8787 -v shorproof-relayer:/data \
  --memory 512m --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  shorproof-relayer
```

Fund the printed address with testnet ETH. `deploy/vps/deploy-relayer.sh` does all of this over SSH for a server (`--init-key` the first time).

### In front of it

Serve it over HTTPS with a rate limit. `deploy/vps/nginx-relay.conf` is ours: access logs off, 6 spends a minute per client and 60 `/info` or `/health` reads. It forwards `/relay`, `/swap`, `/order`, `/cancel`, `/info` and `/health` (and `/indexer/`); leave out `/order` and `/cancel` if your solver is off. Keep access logs off: nginx logs every client's IP by default.

## Settings

Environment variables, from `services/relayer/src/config.ts`:

| Variable | Default | What it does |
|---|---|---|
| `RELAYER_PRIVATE_KEY` | required | Sends the transactions and receives the fees. Keep the file mode 600. |
| `SHORPROOF_POOL_TESTNET` | required | The default pool. The wallet uses Pool v2, `0xa6b1874d36aA7C0EED8D70191f3686839336aCEA`. |
| `RELAYER_EXTRA_POOLS` | none | More pools, comma-separated. Requests name their pool, so one relayer can serve several. |
| `RELAYER_ALLOWED_ORIGIN` | `*` | CORS origin. Set it to the wallet's origin. |
| `RELAYER_MIN_FEES` | `{}` | JSON map of token address to minimum fee, in the token's raw units. |
| `RELAYER_DEFAULT_MIN_FEE` | `0` | Minimum fee for tokens not in the map. If only you use it, 0 is fine: you'd pay yourself. |
| `RELAYER_MIN_DEADLINE_SECONDS` | `120` | Refuses spends that expire sooner than this. |
| `RELAYER_MAX_QUEUED` | `8` | Requests waiting at once. More get `503 relayer busy`. |
| `RELAYER_MIN_ETH_WEI` | `200000000000000` | Below this balance, refuses with `503 relayer is out of gas funds`. |
| `ROBINHOOD_TESTNET_RPC_URL` | public testnet RPC | Your own RPC, if you have one. |
| `RELAYER_PORT` | `8787` | |
| `RELAYER_CHAIN_ID` | `46630` | Only 46630 is accepted. |

The batch solver (Pool v3) is off unless both `RELAYER_SOLVER_SEED` (32 bytes of hex, secret: it opens sealed orders) and `RELAYER_BATCH_POOLS` are set. It also needs `RELAYER_V4_QUOTER`. Leave it off unless you mean to settle a pool's batches. A batch is priced once, and a solver can fill only the orders sealed to its own key. In Docker, the solver keeps its sealed orders and the proving CRS in `/data`. Mount a volume there and allow it 512 MB of memory.

## What it does with a request

| Endpoint | |
|---|---|
| `GET /info` | Chain, pools, the relayer's address, minimum fees and deadline, and the solver's key if it has one. Wallets read this first: the proof must name this address and pay at least this fee. |
| `GET /health` | Liveness. |
| `POST /relay`, `POST /swap` | A spend or a private swap. |
| `POST /order`, `POST /cancel` | Batch orders (sealed opening required) and cancels, when the solver is on. |

Before spending any gas it checks:
- the request is under 64 KB;
- the pool is one it serves and the token is listed there;
- the proof names its address, the fee meets its minimum, and the deadline is far enough away.

It then **simulates the exact call**, which runs the on-chain verifier, and broadcasts only what simulated. Transactions go out one at a time from its key.

## Point a client at it

- **Web wallet.** The relayer URL is set when the wallet is built, and the hosted wallet's CSP allows only our relayer. To use yours, build the wallet yourself: `VITE_RELAYER_URL=https://your-relayer pnpm --filter @shorproof/web dev` (or `build`, then serve `apps/web/dist` with the headers in [WEB.md](WEB.md)). The dev and preview servers add `VITE_RELAYER_URL` to their CSP.
- **MCP server.** Set `SHORPROOF_RELAYER_URL`, or `relayerUrl` in its config ([MCP.md](MCP.md)).
- **SDK.** `relay(url, tx, pool)`, `relaySwap`, `relayOrder` and `relayCancel` in `@shorproof/sdk`, with `getRelayerInfo(url)` first.
- **End-to-end runs.** `E2E_RELAYER_URL=http://localhost:8787 pnpm --filter @shorproof/sdk e2e:testnet` ([TESTNET.md](TESTNET.md)).

## Or skip the relayer

In the wallet, choose **My connected wallet** under "Submitted by". Your ordinary wallet then sends the spend and pays the gas. No relayer is involved, but your wallet's address is on the transaction, so that spend is linked to you. The app says so next to the option.
