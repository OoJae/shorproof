# MCP server: private trading for AI agents

`apps/mcp-server` (`shorproof-mcp`) is an MCP server that lets an AI client such as Claude Code or Claude Desktop trade privately in Shorproof Pool v3 on Robinhood Chain **testnet**:

- It makes the proof on your machine (about 0.5 s).
- A relayer submits the transaction, so none of your addresses appear on-chain.
- The output stays in the pool.

It runs on testnet only, with test tokens. There is no mainnet setting.

> **Status (2026-12-13):** the server uses Pool v3 by default: private swaps plus batch orders. A batch was placed, cancelled and settled through these tools on testnet via the public relayer on 2026-12-13 ([TESTNET.md](TESTNET.md#pool-v3-sealed-size-batch-auctions-deployed-2026-12-11-live-2026-12-13)). Earlier versions used Pool v2. Each pool has its own keys, so notes from Pool v2 are reached with `"pool": "v2"` (below).

## Tools

| Tool | Kind | What it does |
|---|---|---|
| `get_private_balance` | read | This key's private balances per token, rebuilt locally from chain events |
| `get_quote` | read | Expected output, the minimum this server would accept, and the relayer fee |
| `private_swap` | write | Sells from the private balance: proved locally, sent by the relayer, checked on receipt |
| `get_policy` | read | Agent mode: tokens, pairs, caps, expiry and swaps left today. Owner mode: the auto-approve sizes |
| `place_order` | write | Pool v3 only. A sealed batch order: proved locally, its terms sealed to the solver, placed by the relayer |
| `list_orders` | read | Pool v3 only. This key's batch orders: open, filled (with the amount received), refunded or cancelled |
| `cancel_order` | write | Pool v3 only. Cancels an open order; the amount and the solver fee come back |

The three order tools appear only when the pool has batch auctions ([BATCH.md](BATCH.md)): on Pool v3, the default, all seven show; with `"pool": "v2"`, the first four. See [Batch orders](#batch-orders-pool-v3).

There is deliberately **no tool that sends, withdraws, unshields, or funds or revokes an agent**. Through this server, an AI client can only swap between the pool's listed tokens. Value never leaves the pool. Funding and revoking agents are commands for the person at the terminal (below).

Pairs on the pool today: `AMD/AMZN` and `NFLX/PLTR` (testnet stock tokens, shallow pools).

## Two modes

**Agent mode (recommended, the default).**
- The server holds an *agent credential*: a key derived from your phrase for one agent index, plus the policy it trades under.
- The circuit enforces the policy on-chain. It covers:
  - which tokens and pairs;
  - the most it can sell per swap;
  - the most fee it can pay;
  - swaps per UTC day;
  - an expiry.
- The agent can never unshield or transfer.
- If the credential leaks, the damage is bounded by the policy until you revoke it. See [SWAP.md](SWAP.md#agent-sub-accounts-policy-notes) for exactly what a policy does and does not stop.

**Owner mode.**
- The server holds your recovery phrase for this pool, so the AI client can trade **all** of that phrase's private funds in this pool.
- There is no on-chain policy here. The only limits are this server's tool surface and the auto-approve limits in its config, all enforced locally.
- Use it on a machine you trust, with small amounts.
- **Don't use owner mode with an AI client that can run shell commands** (Claude Code with its Bash tool, for example). A program running as you could use the phrase directly, outside every limit here.
  - On macOS, the phrase is stored so that each read needs your click in a system dialog. Click **Allow**, never **Always Allow**.
  - Linux's Secret Service has no such per-app rule.
  - Agent mode doesn't have this problem: whatever holds the agent key is still bound by its on-chain policy.

## Setup

From the repo, with dependencies installed (`pnpm install`):

```bash
cd apps/mcp-server
alias shorproof-mcp="$PWD/node_modules/.bin/tsx $PWD/src/cli.ts"

shorproof-mcp setup     # one time: the pinned 2 MB proving setup, checked against src/pins.json
                        # (or: shorproof-mcp setup --from ../web/public/crs to copy it without a download)
shorproof-mcp status    # what is configured; never prints secrets
```

### Agent mode

On **your** machine (the owner):

```bash
shorproof-mcp import-owner          # your 24-word phrase, typed at a hidden prompt (or piped on stdin)
shorproof-mcp issue-agent --index 0 \
  --token AMD:0.02:0.002 --token AMZN:0.02:0.002 \
  --pair AMD/AMZN --days 7 --swaps-per-day 3 \
  --fund AMD:0.05 --out agent-0.json
```

- `--token SYMBOL:maxPerSwap:maxFee`: a token the agent may sell or buy, the most it may sell per swap, and the most relayer fee it may pay. Repeat for each token.
- `--pair A/B`: a pair it may trade. Repeat as needed.
- `--out` writes the credential with mode 600. `--install` stores it on this machine instead.

On the **agent's** machine:

```bash
shorproof-mcp import-agent agent-0.json && rm agent-0.json
```

Later, from the owner's machine:

```bash
shorproof-mcp fund-agent --index 0 --fund AMD:0.05     # top up
shorproof-mcp revoke-agent --index 0                   # move all of agent 0's notes back to you
```

- Each agent index is a fixed key, so an index is never re-issued.
- Once revoked, an index is never funded again.
- To start over, issue a new `--index`.
- `revoke-agent` repeats until a fresh sync finds nothing worth moving. That catches an agent swap that lands meanwhile.
  - It lists anything it couldn't move, such as notes worth less than the relayer fee allows, or a relayer that refused, and exits with status 2.
  - Run it again (or with another relayer) until it reports nothing left.

### Owner mode

```bash
shorproof-mcp import-owner
```

and set `"mode": "owner"` in the config (below). Every owner-mode swap asks the human first, unless the config sets `autoApproveUpTo` for that token. Even then, it asks once the 24-hour total of auto-approved sells would pass `autoApproveDailyUpTo`.

### Connect a client

Claude Code:

```bash
claude mcp add shorproof -- "$PWD/node_modules/.bin/tsx" "$PWD/src/cli.ts" serve
```

Claude Desktop (`claude_desktop_config.json`), with absolute paths:

```json
{
  "mcpServers": {
    "shorproof": {
      "command": "/path/to/repo/apps/mcp-server/node_modules/.bin/tsx",
      "args": ["/path/to/repo/apps/mcp-server/src/cli.ts", "serve"]
    }
  }
}
```

Use the repo's own `tsx` (as above), not `npx tsx` from another directory, which may fetch a package from npm.

## Config

`~/.config/shorproof-mcp/config.json` (or `$SHORPROOF_MCP_CONFIG`). Settings are not secret: **keys never live here**. Unknown settings are an error.

```json
{
  "mode": "agent",
  "relayerUrl": "https://relay.shorproof.dev",
  "rpcUrl": "https://rpc.testnet.chain.robinhood.com",
  "autoApproveUpTo": { "AMD": "0.02" },
  "autoApproveDailyUpTo": { "AMD": "0.1" },
  "maxSlippageBps": 100,
  "maxFeeBps": 100,
  "pool": "v3"
}
```

| Setting | Default | Notes |
|---|---|---|
| `mode` | `agent` | `agent` or `owner` |
| `relayerUrl`, `rpcUrl` | the public ones | Must be https (http only on localhost). Env overrides: `SHORPROOF_RELAYER_URL`, `SHORPROOF_RPC_URL` |
| `autoApproveUpTo` | owner: 0 for every token; agent: unlimited | A sell (amount plus fee) above this needs a human "yes" in the client. Agent-mode swaps are already capped by the policy |
| `autoApproveDailyUpTo` | 5 × `autoApproveUpTo` (agent: unlimited) | Past this total of auto-approved sells in any 24 hours, every sell asks. Recorded in `auto-approved.json` next to the config file, so a restart doesn't reset it |
| `maxSlippageBps` | 100 | The most a caller may ask for; the hard ceiling is 1000. Default per swap: 50 |
| `maxFeeBps` | 100 (1%) | The largest relayer fee accepted, as a share of what the swap, order, funding or revoke moves; the hard ceiling is 1000. A relayer asking more is refused before anything is proved |
| `pool` | `v3` | `v3` (swaps and batch orders) or `v2` (swaps only). Nothing else, never an address. Keys are per pool: the same recovery phrase derives different keys in each, the keychain holds one entry per pool, and agent credentials work in one pool only. Moving to v3: run `import-owner` again with the same phrase, then issue new agent credentials. Set `v2` to reach notes left there |

`SHORPROOF_MCP_DEPLOYMENT` (env only) names a deployment JSON to use instead of the `pool` setting, such as a pool deployed on a fork. It is refused unless `rpcUrl` is localhost, and the chain id must still be testnet's.

**Where keys live:**
- macOS Keychain: service `dev.shorproof.mcp`, via `security`, with the value passed on stdin rather than argv.
  - The owner phrase and issued agent credentials are stored with no trusted apps, so each read asks you in a system dialog. A fund or revoke asks twice: once for the phrase, once for the agent's credential.
  - The agent credential that `serve` uses in agent mode doesn't ask.
- Linux Secret Service: `secret-tool`.
- `SHORPROOF_MCP_KEYFILE`: a mode-600 JSON file. Only for tests and forks; the server warns on every start.

## How a swap runs

1. **Refusal windows.** The server refuses swaps in the last 3 minutes and the first minute of the UTC day. Proofs are bound to the day, and the relayer refuses the last minute. It checks again after the human answers.
2. **Sync.** It syncs the key's notes from chain events and picks inputs: the smallest single note that covers the sale, otherwise the two largest.
3. **Policy check (agent mode).** It checks the policy locally first, so a swap the circuit would reject fails fast with a clear reason (cap, pair, fee, expiry, or tickets used today).
4. **Fee, quote and minimum.** It refuses a relayer fee above `maxFeeBps`. It then quotes on-chain (Uniswap v4 quoter) and sets the minimum output from the requested slippage.
5. **Human approval.** If the sale plus fee is above the auto-approve size, or would pass the 24-hour auto-approve total, it asks the human through **MCP elicitation**:
   - The client shows the person the amounts, pair and fee, and the model can't answer.
   - Anything but an explicit approve is a no.
   - A client without elicitation support gets a refusal, never a silent swap.
6. **Bound transaction.** It builds the transaction with this relayer's address, fee and deadline bound into the proof. It checks the binding hash against the pool contract, proves locally, and hands the proof to the relayer.
7. **Receipt check.** It checks the receipt:
   - it succeeded;
   - it was sent by the relayer the proof is bound to;
   - its `Swapped` event carries **this proof's nullifiers**, so a relayer can't pass off another transaction as yours.

   Then it resyncs. If the relayer accepted the swap but the result can't be confirmed, the server says the swap may still execute and to check the balance before retrying.

Swaps are serialized per server, so two tool calls can't spend the same note.

## Batch orders (Pool v3)

A batch order joins the current 10-minute window instead of trading now. Every order in a window fills at one price, and its size, side and limit never appear on-chain ([BATCH.md](BATCH.md)).

**`place_order`** runs like a swap, with these differences:
1. **Solver check.** The relayer's `/info` must list a solver for this pool, with a well-formed X-Wing key. Otherwise nobody would settle the order, so it is refused.
2. **Limit.** The limit is the server's own quote less `slippage_bps`. The order fills at the batch price only if that gives at least the limit; otherwise it is refunded, and the solver keeps the fee.
3. **Policy and approval.** The order circuit enforces the agent's policy as a swap does, and an order uses one of today's tickets. The sell plus fee counts toward the auto-approve sizes, and above them the human is asked, with the limit, today's price and the window's closing time.
4. **Sealing.** The proof is made locally. The order's opening (side, size, limit, fee, output) is sealed to the solver's X-Wing key and bound to the order commitment. The relayer refuses plaintext terms.
5. **Receipt check.** The receipt must come from the relayer and carry an `OrderPlaced` event with this order's commitment.

**`list_orders`** rebuilds each order from chain events: `open`, `filled` (with the amount received), `refunded` (limit not reached, fee charged) or `cancelled` (fee returned). An order settles within an hour after its window closes. After `settleBy`, an open order can only be cancelled.

**`cancel_order`** proves an unpriced settlement of just that slot and has the relayer submit it. Before proving, it checks the Pool's view of the batch to confirm the order is still open. The receipt must carry the batch's `BatchSettled` event. An order whose fee can't be rebuilt from chain data (it spent a note this key never saw) can't be cancelled here.

What is public for an order: the pair, the route and the window it was placed in. Each batch's settlement shows totals per side and the price. A lone order on its side reveals its size through those totals, so orders hide best in busy windows.

## Threat model

| Risk | What limits it |
|---|---|
| The AI model ignores the user's wishes or limits | The tool surface (no sends or withdrawals). Agent mode: the on-chain policy. Owner mode: per-swap and 24-hour auto-approve limits, then elicitation, enforced by this server only |
| The AI client can run shell commands | Agent mode: anything it reads is still policy-bound. Owner mode: don't. On macOS the phrase needs a click to read, but a program running as you is otherwise you |
| Prompt injection through chain or relayer data | Token names come from the pinned deployment, never from the chain. Text from outside services is stripped of control characters and of the label's own delimiters, capped, and labelled `[untrusted text from …]`. The server instructions tell the model to treat it as data |
| A dishonest relayer | The server checks chain id and pool in `/info`. Its fee is capped at `maxFeeBps` and shown to the human. Relayer address, fee and deadline are bound into the proof, so the relayer can't change them. The receipt must come from that relayer and carry this proof's nullifiers. The minimum output is set by this server from its own quote. A relayer can still refuse, delay, or front-run within the minimum |
| A leaked agent credential | Bounded by the policy: at most `(max sold + max fee) × swaps per day` per UTC day, only on the owner's pairs, never out of the pool. Revoke moves the funds back; the index is then never funded again |
| The owner's phrase | Typed at a hidden prompt or piped on stdin, never argv. A multi-line paste is read whole, so none of it reaches the shell. Stored in the OS keychain, behind a prompt on macOS. Never printed, never in an MCP response. In `serve`, stdout carries only MCP messages: every log, including the prover's, goes to stderr |
| Tampered proving data | Compiled circuits and the 2 MB setup are checked against SHA-256 pins before use |
| The solver (batch orders) | It learns each order's side, size, limit and fee, but not whose it is. It can skip an order (cancel it for free) or trade ahead of the batch's AMM leg; the limit bounds both. Openings reach it sealed with X-Wing, never in classical-only encryption |

**What it does not hide:**
- A swap's tokens, amounts, route and time are public on-chain, as for every Pool v2 swap. A batch order hides its amounts and side, but not its pair or window.
- The relayer also sees the request and your IP.
- The link to *you* is what stays private.
- Fund safety still rests on BN254 proofs, so it is not quantum-safe yet. See [CLAIMS.md](CLAIMS.md).

**Thin pools.** The testnet pools are shallow, so prices move with every trade. Keep caps and slippage small.

## Testing

```bash
pnpm --filter @shorproof/mcp-server test       # units + an in-memory MCP client (elicitation yes/no/absent, order tools)
```

**End-to-end on an anvil fork of testnet.** A scripted MCP client drives the real `serve` process over stdio, with real proofs and the real Pool v2 contracts. The routes are switched on in the fork's storage.

```bash
anvil --fork-url https://rpc.testnet.chain.robinhood.com --code-size-limit 98304 --port 8545
# a local relayer on the fork, using anvil's own test account #1 (never a real key):
cd services/relayer && env RELAYER_PRIVATE_KEY=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d \
  ROBINHOOD_TESTNET_RPC_URL=http://127.0.0.1:8545 \
  SHORPROOF_POOL_TESTNET=0x1c100B54143dAEEEc01D9EEe193f52883B09a2ad \
  RELAYER_EXTRA_POOLS=0xa6b1874d36aA7C0EED8D70191f3686839336aCEA npx tsx src/server.ts
# then, with TESTNET_DEPLOYER_PRIVATE_KEY in .env (it shields test AMD on the fork only):
pnpm --filter @shorproof/mcp-server e2e:fork
```

The script refuses to run unless the RPC is anvil. It checks:
- **Owner mode:**
  - a small swap goes through without a question;
  - a bigger one goes through after a "yes";
  - a declined one sends nothing;
  - another small swap that would pass the 24-hour auto-approve total asks first.
- **Agent (issued, funded):**
  - two swaps within its policy succeed;
  - an over-cap sale, a pair outside the policy, and a third swap on a two-a-day policy are all refused.
- **Revoke:**
  - funds move back to the owner;
  - `fund-agent` then refuses the revoked index.

Explorer links it prints are for the fork, so they don't resolve on the public explorer.

**Batch orders (Pool v3) on a fork.** `pnpm --filter @shorproof/mcp-server e2e:batch` is self-contained. It starts its own fork and relayer, deploys Pool v3, and drives `place_order`, `cancel_order` and `list_orders` through a real solver settlement. It needs anvil and forge, and reads no `.env`. Steps and the last run's numbers: [BATCH.md](BATCH.md#end-to-end-on-a-fork-e2ebatch).

**2026-12-07 run:** all steps passed. Proofs took 0.3–0.5 s each, and the owner's final balance matched the shielded amount minus the sales, plus the agent's returned notes, exactly.
