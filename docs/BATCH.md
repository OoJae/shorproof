# Sealed-size batch auctions (Pool v3)

Status: built and tested (circuits, contracts, SDK solver, real-proof fixtures). **Live on testnet since 2026-12-13:** routes applied, the public relayer runs the solver, and a batch settled end to end (see "Status" below). Unaudited.

A private swap (SWAP.md) hides who traded, but its size and direction are public, like every AMM trade. A batch order hides those as well:
- the trader commits to a side, size, limit and fee, and escrows the input in the Pool;
- after a 10-minute window, a solver settles every order in the batch with one proof:
  - the two sides net against each other, and only the residual trades on Uniswap v4;
  - everyone gets the same price, anchored to the AMM's average price on that residual;
  - each order is filled at or above its limit, refunded, or left open;
  - only per-side totals are published.

`BatchPool is Pool`, so shields, joinsplits, swaps and every emergency rule in Pool v2 carry over unchanged. Pool v2 can't be upgraded, so this is a new pool (v3) with its own registry, verifiers and hatch (`BatchHatch`).

Nothing about an individual order is ever on-chain in encrypted form. Orders are hash commitments, and their openings go only to the solver, off-chain. A future quantum computer reading the chain therefore learns no more than anyone can today (see "What is public").

## Lifecycle

| Step | Who | Call | Proof |
|---|---|---|---|
| Place | the trader (through a relayer) | `placeOrder(OrderTx)` | `circuits/order` |
| Window closes | — | 10 minutes, `window = block.timestamp / 600` | — |
| Priced settlement (once) | the solver, during the hour after the window closes | `settle(BatchTx)` with `filled ≠ 0` | `circuits/batch` |
| Cancel / take back | the owner, at any time | `settle(BatchTx)` with `filled = 0` | `circuits/batch` |
| Hatch exit | the owner, after a hatch trigger | `BatchHatch.revealOrder` | none (pure Poseidon2) |

A batch is keyed by `keccak256(abi.encode(tokenA, tokenB, routeId, window))` with `tokenA < tokenB`. It holds 16 slots, and the 17th order in a window reverts with `BatchFull`. Wallets then wait for the next window.

## Placing an order (`circuits/order`, 16,326 gates)

The order circuit is the swap circuit with the trade made private. It does the following:
- spends up to two notes of one key, asset and policy;
- appends a change note, using the same change hint as a swap;
- instead of an amount and an output partial, publishes two values:
  - `commitment = P2(T_ORDER, out_partial, side, amount_in, min_out, fee)`;
  - `hint = amount_in + min_out·2^112 + P2(T_ORDER_HINT, nk, nf_0) mod p`. Only the owner can open it: `openOrderHint` in the SDK. Wallets track their orders without storing anything.

Here `out_partial = P2(T_PNOTE, npk, P2(T_SWAP_RHO, nk, nf_0, 1), policy_hash)`, so whatever the order settles into is a note of the same key and policy. `side = false` sells `token_a` for `token_b`.

### Public inputs

| # | Input | Checked by `BatchPool` |
|---|---|---|
| 1 | `root` | in the root history |
| 2–3 | `nullifiers[2]` | unspent; marked spent |
| 4 | `change_commitment` | `< p`; appended |
| 5 | `change_hint` | `< p`; emitted |
| 6 | `commitment` | `< p`, non-zero (0 marks a closed slot); stored in the batch slot |
| 7 | `hint` | `< p`; emitted |
| 8–9 | `token_a`, `token_b` | `token_a < token_b`; **both** open for deposits, since either may be the output |
| 10 | `route` | `keccak256(route) mod p`, allowlisted |
| 11 | `epoch` | `block.timestamp / 1 day` |
| 12 | `ticket` | unused; marked used (the same set as swaps) |
| 13 | `ext_hash` | `swapExtHash(address(0), deadline)`: placing pays no relayer fee |

### Constraints (beyond the swap circuit's)
- `0 < amount_in < 2^112`, `0 < min_out < 2^112` and `fee < 2^112`, so sums of 16 of them never wrap.
- The spent notes are in `side ? token_b : token_a`.
- Conservation: `in_0 + in_1 = change + amount_in + fee`. The order's `fee` is the solver's fee, held in escrow with the input.
- Agent orders pass `policy.check_swap(asset_in, asset_out, amount_in, fee, route, epoch, k)`. They get the same limits as agent swaps (assets, routes, `max_in`, `max_fee`, expiry, tickets per UTC day), and the output stays under the agent's key and policy.

The Pool spends the nullifiers and the ticket, stores the commitment, and appends the change. **No token moves and `accounted` doesn't change:** the escrow is note-backed balance that currently sits in no note.

## Settling a batch (`circuits/batch`, N = 16, 13,935 gates)

The settlement proof opens every slot it touches and proves an output for each one. Each slot has a private status:

| Status | Requires | Output (appended as a note) | Fee |
|---|---|---|---|
| fill | `den ≠ 0`, `q = floor(x·num/den) ≥ min_out`, `q > 0` | `P2(T_CM, out_partial, token_out, q)` | charged |
| refund, priced | `den ≠ 0`, `q < min_out` | `P2(T_CM, out_partial, token_in, x)` | charged |
| refund, unpriced | `den = 0` (a cancel, or a take-back after the window) | `P2(T_CM, out_partial, token_in, x + fee)` | not charged |
| skip | — | `0`; the order stays open | — |

The public inputs are listed below. On-chain, a fill and a refund look the same: both append one opaque commitment.

| # | Input | Set by `BatchPool` |
|---|---|---|
| 1–2 | `token_a`, `token_b` | the batch's pair |
| 3–4 | `filled[2]` | from the transaction: `amount_in` summed over fills, per side (0 = A sellers) |
| 5–6 | `fees[2]` | from the transaction: the charged fees, per side |
| 7–10 | `num[2]`, `den[2]` | **computed by the Pool** (see "Clearing"); `den = 0` means no price |
| 11 | `ext_hash` | `swapExtHash(relayer, deadline)` |
| 12–27 | `orders[16]` | the stored commitment if the slot is open, else `0` |
| 28–43 | `outputs[16]` | from the transaction |

The constraint that matters most: a closed or empty slot enters the proof as `0`, and no opening hashes to 0, so that slot can only be skipped. No order can be settled twice. As defence in depth, `_appendOutputs` reverts with `SlotClosed` if a non-zero output targets a closed slot, which holds even under a forged proof (`test_refund_closedSlotCanNeverPayTwice`).

`div_floor` is the only `unconstrained` function in the circuits. It is a bitwise long division whose results are fully constrained right after it: `q, r < 2^128` are explicitly bit-bounded, and when `den ≠ 0`, also `r < den` and `x·num = q·den + r` in the field. With `num, den < 2^120` and `x < 2^112`, both sides stay below `2^233`, far under `p`, so the field equation is an integer one.

## Clearing (`BatchPool._clearing`)

A priced settlement names the side that trades on the AMM, `h` (`sellA` ? A : B), and two amounts: `delta` of token h goes to the AMM, which must return at least `ammOut` of token l. With `xh = filled[h]` and `xl = filled[l]`:

- h-sellers share `xl + ammOut` of token l: `num[h]/den[h] = (xl + ammOut) / xh`;
- l-sellers share `xh − delta` of token h: `num[l]/den[l] = (xh − delta) / xl`.

Fills round down, so outputs never sum to more than the Pool holds for them. The dust stays in the Pool, counted in `accounted` but in no note.

These two ratios describe one price exactly when `E = xl·delta − ammOut·(xh − delta) = 0`, which is the AMM's average price on the residual, `ammOut/delta`. The Pool allows a small, one-directional slack:

| Case | Who it favours | Bound |
|---|---|---|
| `E < 0` | l-sellers | `−E·10⁴ ≤ ammOut·xh·10`: h-sellers get the AMM's average price, less at most 10 bps |
| `E ≥ 0` | h-sellers | `E·10⁴ ≤ delta·xl·(10 + roundTripFeeBps)`: l-sellers get up to the pool's round-trip fee less than `delta/ammOut` |

Why the round-trip allowance is fair to l-sellers:
- trading on the AMM themselves, l-sellers would pay the pool fee on top of a price that already includes one fee, so they do no worse here;
- without the allowance, a batch whose ratio already falls inside the AMM's spread couldn't settle at all;
- with it, such a batch settles with a tiny residual.

`roundTripFeeBps` comes from the adapter (`IBatchAdapter`):
- `UniV4SwapAdapter` reports `ceil(2·fee/100)` and rejects dynamic-fee pools;
- the Pool caps it at `MAX_ROUND_TRIP_BPS = 200`, so a bad adapter can't widen it further.

Further rules:
- `delta = 0` is refused: with no AMM trade nothing anchors the price.
- A one-sided batch must send everything to the AMM: `xl = 0 ⇒ delta = xh`.
- With no l fills, `num[l]/den[l]` is set to `xh/ammOut`, the inverse of h's price. The circuit uses it to check that refunded l orders really miss their limit.
- `filled`, `fees`, `delta` and `ammOut` are all below `2^112`, which keeps `num` and `den` below `2^120`.

**Per-order limits hold whatever the solver does.** The tolerance only governs fairness *between* the sides; a filled order always gets at least its `min_out`.

### The AMM trade (`_tradeResidual`)
The Pool sends exactly `delta` to the adapter and measures its own balances:
- the input balance must drop by exactly `delta`;
- the output must be `≥ ammOut` and at most `ammOut·(1 + 50 bps)`, where 50 bps is `MAX_SURPLUS_BPS`;
- any surplus stays in the Pool, unaccounted, and only `ammOut` is added to `accounted`, under the asset's cap.

The solver sets `ammOut` slightly under the quote (`bufferBps`, 5 by default), so a small price move doesn't make the settlement revert.

### Outflow limits
Escrow doesn't move tokens, so only settlement draws on the rate limits:
- the AMM token pays `delta` plus its side's fees;
- the other token pays its side's fees;
- both are checked before the costly verify.

Refunds and fills are new notes inside the Pool, not outflows.

## Timing, fees and incentives

| Rule | Why |
|---|---|
| Priced settlement only within `[windowEnd, windowEnd + 1 h)`, once per batch (`settled`) | One price per batch; nobody can re-price an order later |
| Unpriced settlement (`filled = 0`, `fees = 0`, `delta = 0`, `ammOut = 0`) at any time, including before the window closes, and it doesn't set `settled` | An owner can always cancel. A cancel can't block the priced settlement, only make one solver transaction revert, at most once per order |
| The solver earns `fee` on fills and on priced refunds | It is paid for settling, including when an order's limit was out of reach at the batch price |
| Cancels and take-backs refund `x + fee` | Leaving a solver costs nothing |
| Skipping earns nothing | Skipped orders stay open. After the priced settlement they can only be taken back for free |
| Unpriced settlement has no fees, so a relayer earns nothing for submitting one | At about 3M gas it costs ~0.00003 ETH at current prices. If the owner submits it from their own account, that account is linked to the slot |

The solver plans greedily (`planBatch` in `packages/sdk/src/batch.ts`):
1. Fill everything.
2. Compute the price (`clearResidual`):
   - one side empty: sell it all;
   - one side heavy: bisect for the residual where `E ≈ 0`;
   - otherwise, inside the spread: the smallest residual that anchors the price, in the direction that tilts it least.
3. Refund the fill that misses its limit by the most, then repeat from step 2.
4. An order refunded earlier that the final price would fill is skipped instead, so its owner can take it back free rather than pay a fee for a refund it didn't deserve.

## Emergency exit (`BatchHatch`)

After a hatch trigger the Pool can't settle or refund, so the set of open orders is frozen along with the tree. An open order is in no note, so it is claimed from its opening, which consists of:
- the owner's `sk` (the owner's key for an agent order, as with notes);
- the output's `rho` and `policy_hash`;
- the pair, route, window and slot;
- `side`, `amount_in`, `min_out` and `fee`.

`BatchHatch` rebuilds the commitment with Poseidon2 exactly as `circuits/order` does. It then requires `orderOpen(key, slot)` and `orderAt(key, slot) == commitment`, and records a claim for `amount_in + fee` of the input token.

Commit, reveal and pro-rata payout follow the same rules, windows and totals as note claims. The claim id is `keccak(key, slot) | 1<<255`, which can never equal a note nullifier (`< p`). The cross-language vector `vectors/shorproof-v1.json` (`order`) pins the commitment and hint in Noir, TypeScript, Python and Solidity.

## What is public

| Public | Hidden |
|---|---|
| The pair and route of every order, and its window (placement time) | Who placed it; the notes spent; the change amount |
| How many orders each batch received | Each order's side, size, limit and fee |
| Per side: total sold by filled orders (`filled`), total fees charged (`fees`) | Which orders filled and which were refunded (`status` is private) |
| The price (`num/den`), the AMM residual (`delta`, `ammOut`) | Output tokens and amounts (opaque commitments) |
| Which slots got an output, and which are still open | The link between an output note and its later spend (nullifiers, as for every note) |

What the trader should know:

1. **A lone order on its side reveals its size.** When only one filled order sells on a side, `filled` and `fees` for that side are exactly its `amount_in` and `fee`. Hiding size and side needs other orders in the batch, so it works best in busy windows. A wallet can show how many orders a batch already holds before placing, though not their sides.
2. **The solver sees the openings, not the owners.** For each order it learns side, size, limit, fee and `out_partial`, but not the key behind `out_partial`. It could skip an order (the owner cancels for free) or trade ahead of the residual. Each order's `min_out` bounds that, as with any AMM trade. Openings reach the solver sealed with X-Wing (see "Relayer and solver"), because anything sent over classical TLS alone would be open to harvest-now-decrypt-later.
3. **Timing.** An order is placed and settled at public times, and the window narrows when it was placed. Fees should be standard values, because an unusual fee can identify an order.
4. **Soundness is BN254**, as for the whole pool (AUDIT.md, risk 1). The contract checks above don't rely on the proof: closed slots, outflow limits, caps, surplus and conservation of the AMM leg are all checked on-chain.

## Gas and sizes

| | Gates | Gas |
|---|---|---|
| `placeOrder` (order proof, 13 public inputs) | 16,326 | ≈ 5.5M |
| `settle`, 3 outputs (batch proof, 43 public inputs) | 13,935 | ≈ 3.6M plus the v4 swap |

For comparison, a private transfer costs about 4.6M gas (TESTNET.md). Both circuits are in the 2^14 size class and prove in about 1 s natively.

## Tests

- **`circuits/order`: 19 tests.**
  - Owner and agent orders, and the hint opening with `nk`.
  - Rejects:
    - inflation;
    - committing to other terms;
    - output to another key or without the policy;
    - a wrong hint, or a side that isn't the notes' asset;
    - zero or `2^112` amounts;
    - a wrong ticket;
    - an agent over `max_in`, over `max_fee`, on a route outside its policy, or over its ticket quota.
- **`circuits/batch`: 20 tests.**
  - A mixed batch, rounding, refund-only after close, and the cancel fee rules.
  - Rejects:
    - fills below the limit;
    - refunding a fillable order;
    - overpaying;
    - output to another note;
    - priced refunds returning the fee, and cancels keeping it or charging it;
    - the wrong token;
    - understated totals;
    - fills without a price;
    - opening a closed slot;
    - changed terms, huge ratios and unknown statuses.
- **`contracts/test/BatchPool.t.sol`: 23 tests** (switchable verifier with the public inputs pinned via `vm.expectCall`).
  - Escrow without token movement, and both public-input layouts.
  - Placement rejects, pause and hatch, and a full batch followed by the next window.
  - Settlement:
    - accounting;
    - timing;
    - one-sided batches;
    - the clearing checks;
    - the price tolerance;
    - inside-the-spread batches;
    - the tilt bound;
    - the rate limit and cap;
    - route removal (stops priced settlements only);
    - a zero relayer with fees.
  - Refunds at any time without fees, and that a closed slot can never pay twice.
  - The hatch: matches the cross-language vector, and pays open orders only.
- **`contracts/test/BatchPoolReal.t.sol`: 3 tests, with real proofs and the generated verifiers.**
  - Four orders, then a mixed settlement and a cancel.
  - Tampering fails.
  - An order can't be replayed or retargeted.
- **`packages/sdk/test/batch.test.ts`: 10 tests.**
  - The vectors, and `buildOrder` against the Noir fixture.
  - Clearing on a constant-product AMM, including inside the spread.
  - `planBatch`, and cancels.
  - 40 random batches, each checked against the contract's rules.

### Fixtures
```bash
pnpm --filter @shorproof/sdk fixture:batch           # writes circuits/{order,batch}/Prover*.toml and fixtures/batch/scenario.json
cd circuits
scripts/build-verifier.sh order                      # OrderVerifier.sol + fixtures/order (alice)
scripts/build-verifier.sh batch                      # BatchVerifier.sol + fixtures/batch (the settlement)
scripts/prove.sh order Prover-bob order-bob
scripts/prove.sh order Prover-carol order-carol
scripts/prove.sh order Prover-dave order-dave
scripts/prove.sh batch Prover-refund batch-refund    # dave's cancel
```

## Wallets (`packages/sdk/src/scanner.ts`)

`NoteScanner` follows a wallet's orders from chain data alone:
- **Placement.** An order's change leaf is ours if one spent nullifier is ours and the change opens with our `nk`, as for swaps. Then:
  - `amount_in` and `min_out` come from the order hint;
  - the side comes from the spent note's asset;
  - the fee comes from conservation over the inputs we know. The order commitment must match, or the fee is left unknown.
- **Settlement.** Each output at one of our slots is rebuilt as the one candidate the circuit allows, then kept if it reproduces the commitment:
  - with a price, a fill at `floor(x·num/den)` if that meets the limit, else a refund of `x`;
  - without a price, a refund of `x + fee`.
- **State.** Each order is `open`, `filled`, `refunded` (priced, fee charged) or `cancelled` (unpriced, fee returned). `pricedBatches` lists batches whose one priced settlement has happened.
- **Tickets.** Order tickets are recorded in `usedTickets` too, so agents skip them.

An order that spent a note this wallet never saw (an agent's misbehaviour, see SWAP.md) still shows its change, fill or priced refund. Its fee stays unknown, so a cancel of it isn't recognised from chain data. The wallet that placed it keeps the opening anyway.

`syncFromChain(..., { batch: true })` reads `OrderPlaced` and `BatchSettled` alongside the v2 events. Without it, a v3 pool's root doesn't match, so a wallet can't silently miss orders. Tests: `packages/sdk/test/batchScan.test.ts`, including the BatchPoolReal scenario person by person.

## Relayer and solver (`services/relayer`)

A relayer with `RELAYER_SOLVER_SEED` and `RELAYER_BATCH_POOLS` set runs a solver and publishes `solver.kemPublicKey` (X-Wing) and its batch pools in `/info`.

- **`POST /order`** takes a `BatchPool.OrderTx` plus `sealedOpening`.
  - The opening is sealed with `sealOrderOpening`: X-Wing, bound to the order commitment. Any body carrying a plaintext field (`opening`, `side`, `amountIn`, …) is refused.
  - The relayer opens the seal in memory and checks that the opening hashes to the commitment.
  - It also requires the minimum fee in the order's input token (placing pays it nothing; the fee comes at settlement), today's epoch and a live deadline.
  - Then it simulates and submits `placeOrder`, and stores the **sealed** bytes with the order's batch and slot (`.data/orders.json`, mode 600). Openings are never written or logged in the clear.
- **The solver** runs every 15 s. For each stored batch it acts once the window has closed (plus 20 s), and stops 2 minutes before the settle period ends.
  1. It reads the Pool's view of the batch (open slots and their commitments), so cancelled orders drop out, and opens the openings it holds.
  2. It quotes the residual through the V4 quoter, reads the adapter's `roundTripFeeBps`, and runs `planBatch`.
  3. It proves `circuits/batch` with bb.js (about 0.5 s natively; the compiled circuit is pinned in `src/pins.json`), then simulates and submits `settle` with itself as the fee recipient.
  4. Batches that are already priced, past their period, or hold nothing it can open are dropped. A batch it can't fill yet is retried on the next pass.
- **`POST /cancel`** relays an unpriced settlement (`buildCancel` in the SDK) that the owner proved. Priced settlements are refused there.

The relayer pays gas for placements and cancels and earns only from settled fees. The bounded queue is the only rate limit, which is acceptable on testnet; a mainnet relayer needs a better answer to place-then-cancel griefing. Tests: `services/relayer/test/batch.test.ts`. They cover the wire format, sealing, the policy, the solver against a mock chain, and one real proof of the BatchPoolReal settlement, checked against the fixture's public inputs.

## Web wallet (`apps/web`)

On a pool with batch auctions the Swap tab offers **Batch order** (the default) next to **Swap now**. It quotes the limit from the pool's quoter, refuses to place an order unless the relayer runs a solver for this pool, proves the order in the browser, seals the opening to the solver and checks the `OrderPlaced` receipt. **Your orders** shows each order rebuilt by the scanner and cancels open ones (`buildCancel`, proved in the browser, checked on `BatchSettled`). WEB.md has the details.

## MCP (`apps/mcp-server`)

When the deployment has batch auctions, `shorproof-mcp` adds `place_order`, `list_orders` and `cancel_order` (MCP.md). It quotes the limit itself, re-checks an agent's policy locally, asks the human above the auto-approve size, seals the opening to the relayer's solver, and checks the `OrderPlaced` or `BatchSettled` receipt. Cancels are proved locally (`buildCancel`) and relayed. There is still no tool that sends or withdraws. Tests: `apps/mcp-server/test/server.test.ts` and `units.test.ts`.

## Deploying (`contracts/script/DeployPoolV3.s.sol`)

Testnet (46630) only, modelled on DeployPoolV2, and never broadcast by this repo on its own:
1. **Uniswap v4.** It reuses Pool v2's V4MiniQuoter, its PoolManager and the two 0.3% stock/stock pools, so v2 swaps and v3 batches share liquidity.
2. **Contracts.** It deploys four verifiers (Joinsplit, Swap, Order, Batch), then, by CREATE-address prediction: `UniV4SwapAdapter` → `VerifierRegistry` → `Canaries` → `BatchHatch` → `BatchPool`.
   - The registry holds `JOINSPLIT`, `SWAP`, `SWAP_ADAPTER`, `ORDER` and `BATCH`.
   - The adapter reports `roundTripFeeBps` = 60 for these pools, under BatchPool's 200 bps ceiling.
3. **Setup.** It sets the guardian, lists the five faucet stocks with v2's caps, and queues both routes.
4. **Routes.** `applyRoutes(pool)` allowlists the routes after the 2-day `LOOSEN_DELAY`. Orders and settlements need an allowed route, so nothing trades before then.

Tests:
- `contracts/test/DeployPoolV3.t.sol` runs the script in the test EVM. It checks the wiring, the five slots, the fee, the timelock, the chain guard, and that it refuses a chain without Pool v2's Uniswap.
- **2026-12-07:** run against an anvil fork of testnet (block 162,239,212) with anvil's own test account. It deployed with 49.0M gas estimated in total. The checks:
  - an early `applyRoute` reverted `TooEarly`;
  - after a 2-day warp, `applyRoutes` allowed both routes.

## End to end on a fork (`e2e:batch`)

```bash
pnpm --filter @shorproof/mcp-server e2e:batch    # needs anvil and forge; reads no .env
```

The script starts its own anvil fork of testnet, so it is never stale, and its own relayer on that fork. It uses only anvil's published test keys, plus the testnet deployer's address impersonated on the fork to shield faucet stocks. It never reaches anything but the fork. The steps:

1. **Deploy.** It deploys Pool v3 with `DeployPoolV3.s.sol` and writes the route allowlist into the fork's storage. The timelock itself is covered by the forge test.
2. **Shield.** It shields 0.2 AMD and 0.2 AMZN to a fresh owner phrase.
3. **Orders.** It drives the real `shorproof-mcp serve` over stdio:
   - 0.05 AMD → AMZN, above the auto-approve size, so the human is asked and says yes;
   - 0.03 AMZN → AMD and 0.01 AMD → AMZN, without a question.

   All three join one batch, and the escrowed amounts and fees leave the private balance.
4. **Cancel.** It cancels the 0.01 AMD order. The amount and its fee come back, and a second cancel is refused.
5. **Settle.** It moves the fork's clock past the window; the relayer's solver settles the batch with a real proof. The checks:
   - both orders filled at or above their limits, at one price;
   - the private balances add up to the wei.

**2026-12-07 run:** all steps passed.
- Order proofs took about 0.3 s each, and the cancel proof 0.19 s.
- The batch cleared at 0.98686 AMZN per AMD:
  - 0.05 AMD → 0.049342951923311458 AMZN;
  - 0.03 AMZN → 0.030399478375985524 AMD.
- Gas: `placeOrder` 4.56–4.62M, the cancel 4.55M, the settlement 4.87M.

## Status
- **Indexer.** `services/indexer` serves order and settlement leaves for v3 pools in the SDK's wire format (`OrderLeafWire`, `SettleLeafWire`), with the same mapping as `syncFromChain(..., { batch: true })` (TESTNET.md, indexer section). A v3 instance runs at https://relay.shorproof.dev/indexer-v3/ since 2026-12-13.
- **Pool v3 on testnet.** Deployed 2026-12-11 at `0x438b4467F8f833673e868401a3792b98A429739E` (deployments/testnet-pool-v3.json): 21 transactions, 38.1M gas. Routes were applied on 2026-12-13, after the 2-day delay.
- **Public solver.** From 2026-12-13, the relayer at https://relay.shorproof.dev (0.3.0) runs the solver for Pool v3. Its X-Wing key is in `/info`, and `/order` and `/cancel` are forwarded. The container keeps sealed orders and the CRS in a volume, with 512 MB of memory.
- **End to end on testnet (2026-12-13), through the public relayer** ([TESTNET.md](TESTNET.md), Pool v3):
  - three orders, one of them cancelled;
  - batch `db2a771dd036` settled by the public solver at 0.912660 AMZN per AMD ([0xe8a19634…](https://explorer.testnet.chain.robinhood.com/tx/0xe8a196345b5e5db9e88868263f4bd93cb218aa85ed07ab87bfdab95d1f8b7218), 4,871,711 gas);
  - 0.15 AMD → 0.136899 AMZN and 0.1 AMZN → 0.109570 AMD, both above their limits;
  - the private balances add up to the wei;
  - order gas 4.56–4.62M, the cancel 4.55M, the same as on the fork.
  - Script: `pnpm --filter @shorproof/mcp-server e2e:batch:testnet`.
- **Wallet and MCP server.** Both default to Pool v3 since 2026-12-13. The web wallet's Swap tab places batch orders (its default there), and **Your orders** lists and cancels them; the order and cancel circuits prove in the browser in about 0.3 s (WEB.md, TESTNET.md). `shorproof-mcp` shows the three order tools.
