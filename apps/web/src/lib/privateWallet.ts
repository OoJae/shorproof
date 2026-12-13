/**
 * The private side of the app: the account's keys, its view of the pool, and the transactions
 * it builds. Keys live only in this tab's memory while unlocked; at rest they're in the
 * password-encrypted vault (localStorage).
 */
import {
  type Account,
  accountFromEntropy,
  addressOf,
  assetField,
  BATCH_WINDOW_SECONDS,
  batchOrdersView,
  batchPoolAbi,
  buildCancel,
  buildJoinsplit,
  buildOrder,
  buildSwap,
  bytesToHex,
  type ChainCursor,
  completeCommitment,
  decodeAddress,
  encodeAddress,
  getRelayerInfo,
  type Hex,
  IndexerBehindError,
  isVault,
  MAX_ORDER_AMOUNT,
  minFeeFor,
  minOutForSlippage,
  type Note,
  NoteScanner,
  noteCommitment,
  openVault,
  orderOpeningOf,
  orderPublicInputsArray,
  type OwnedNote,
  type OwnedOrder,
  partialCommitment,
  poolAbi,
  publicInputsArray,
  quoteExactIn,
  randomField,
  relay,
  relayCancel,
  relayOrder,
  relaySwap,
  type RelayerInfo,
  type RelayTransaction,
  RpcBehindError,
  sealOpening,
  sealOrderOpening,
  sealVault,
  settlementPublicInputsArray,
  swapPublicInputsArray,
  syncFromChain,
  syncFromIndexer,
  type Vault,
  XWING_PUBLIC_KEY_BYTES,
} from "@shorproof/sdk";
import { type Address, decodeEventLog, erc20Abi, getAddress, hexToBytes, isAddress, keccak256, type TransactionReceipt, zeroAddress } from "viem";
import { prover } from "../prover/client";
import { type AssetMeta, assetByAddress, DEPLOYMENT, INDEXER_URL, KEY_SCOPE, pairFor, publicClient, RELAYER_URL, type SwapPair } from "./config";
import type { Connected } from "./evm";
import { errorText } from "./format";

// ------------------------------------------------------------------ vault storage

const VAULT_KEY = "shorproof:vault:v1";

export function loadVault(): Vault | null {
  try {
    const v = JSON.parse(localStorage.getItem(VAULT_KEY) ?? "null");
    return isVault(v) ? v : null;
  } catch {
    return null;
  }
}

export async function createVault(entropy: Uint8Array, password: string): Promise<void> {
  const v = await sealVault(entropy, password);
  localStorage.setItem(VAULT_KEY, JSON.stringify(v));
}

export const forgetVault = () => localStorage.removeItem(VAULT_KEY);

export async function unlock(password: string): Promise<Account> {
  const v = loadVault();
  if (!v) throw new Error("no account on this device");
  const entropy = await openVault(v, password);
  try {
    return accountFromEntropy(entropy, KEY_SCOPE);
  } finally {
    entropy.fill(0);
  }
}

// ------------------------------------------------------------------ session

export interface Balance {
  asset: Address;
  total: bigint;
  notes: OwnedNote[];
}

export interface SyncState {
  syncedBlock: bigint;
  leafCount: number;
  balances: Balance[];
  /**
   * Where the wallet's view of the pool came from: "indexer" (leaves and spent nullifiers from
   * the indexer, the newest blocks from Pool events) or "chain" (Pool events only). Null before
   * the first sync.
   */
  source: "indexer" | "chain" | null;
  /** Why the last sync didn't use the configured indexer, if it failed. */
  indexerError: string | null;
  /** Batch orders (Pool v3), oldest first. Empty on other pools. */
  orders: OwnedOrder[];
}

type OnStep = (s: string) => void;

export class PrivateWallet {
  readonly address: string;
  private scanner: NoteScanner;
  private spent = new Set<bigint>();
  private cursor: ChainCursor | null = null;
  private syncing: Promise<SyncState> | null = null;
  /** How many of the indexer's nullifiers we've read (its list only grows). */
  private indexerNullifiers = 0;
  /** True when the current view includes data from the indexer. */
  private fromIndexer = false;
  private synced = false;
  private indexerError: string | null = null;

  constructor(readonly account: Account) {
    this.address = encodeAddress(addressOf(account), KEY_SCOPE);
    this.scanner = this.freshScanner();
  }

  private freshScanner() {
    const { npk, nk } = this.account.spend;
    return new NoteScanner({ npk, nk, kemSecretKey: this.account.kem.secretKey });
  }

  /**
   * Pull new pool data. Concurrent calls share one sync. `onStep` hears about a fallback from
   * the indexer to Pool events.
   */
  sync(minBlock?: bigint, onStep?: OnStep): Promise<SyncState> {
    if (!this.syncing) {
      this.syncing = this.syncOnce(minBlock, onStep).finally(() => {
        this.syncing = null;
      });
    }
    return this.syncing;
  }

  private reset() {
    this.scanner = this.freshScanner();
    this.spent = new Set();
    this.cursor = null;
    this.indexerNullifiers = 0;
    this.fromIndexer = false;
  }

  /**
   * With an indexer (VITE_INDEXER_URL): everything it has published, then the newest blocks
   * from Pool events. Without one, or once it fails: Pool events only, from the deploy block
   * the first time.
   */
  private async syncOnce(minBlock?: bigint, onStep?: OnStep): Promise<SyncState> {
    let indexer = INDEXER_URL;
    for (let attempt = 1; ; attempt++) {
      if (indexer) {
        try {
          await this.pullFromIndexer(indexer);
          this.indexerError = null;
        } catch (e) {
          indexer = undefined;
          this.indexerFailed(e, onStep);
        }
      }
      try {
        // After the indexer, the RPC must have reached its block too, or the roots can't match.
        const floor = INDEXER_URL && this.cursor && (minBlock === undefined || this.cursor.syncedBlock > minBlock) ? this.cursor.syncedBlock : minBlock;
        this.cursor = await syncFromChain(
          publicClient,
          DEPLOYMENT.pool,
          this.cursor ?? { deployBlock: DEPLOYMENT.deployBlock },
          this.scanner,
          this.spent,
          { minBlock: floor, batch: DEPLOYMENT.batch !== undefined },
        );
        this.synced = true;
        return this.state();
      } catch (e) {
        // Public RPCs are load-balanced and can lag a block or two: wait and retry.
        // Anything else (e.g. a root mismatch) means our view may be corrupt: start over,
        // and leave the indexer out for the rest of this sync if its data was in that view.
        if (!(e instanceof RpcBehindError)) {
          if (indexer && this.fromIndexer) {
            indexer = undefined;
            this.indexerFailed(e, onStep);
          }
          this.reset();
        }
        if (attempt >= 5) throw e;
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }

  /**
   * Everything the indexer has published since our last sync, its root checked with the Pool
   * (`isKnownRoot` over the RPC). Spent nullifiers come from its full list, so no RPC is asked
   * about our own nullifiers. Does nothing if the indexer has nothing newer than we have.
   */
  private async pullFromIndexer(url: string): Promise<void> {
    const size = this.scanner.tree.size;
    const spent = new Set<bigint>();
    try {
      const { info, nullifiersSeen } = await syncFromIndexer(url, this.scanner, spent, this.indexerNullifiers, {
        expect: { chainId: DEPLOYMENT.chainId, pool: DEPLOYMENT.pool },
        afterBlock: this.cursor?.syncedBlock,
        isKnownRoot: (root) => publicClient.readContract({ address: DEPLOYMENT.pool, abi: poolAbi, functionName: "isKnownRoot", args: [root] }),
      });
      for (const nf of spent) this.spent.add(nf);
      this.indexerNullifiers = nullifiersSeen;
      const block = BigInt(info.syncedBlock);
      this.cursor = { nextBlock: block + 1n, syncedBlock: block, root: this.scanner.tree.root() };
      this.fromIndexer = true;
    } catch (e) {
      if (e instanceof IndexerBehindError) return;
      // Pages already taken in came from an indexer we no longer trust: rebuild without them.
      if (this.scanner.tree.size !== size) this.reset();
      throw e;
    }
  }

  private indexerFailed(e: unknown, onStep?: OnStep) {
    this.indexerError = errorText(e).slice(0, 160);
    onStep?.(`The indexer didn't work (${this.indexerError}). Syncing from Pool events over the RPC instead…`);
  }

  state(): SyncState {
    const by = new Map<string, Balance>();
    for (const a of DEPLOYMENT.assets) by.set(a.address.toLowerCase(), { asset: a.address, total: 0n, notes: [] });
    for (const o of this.scanner.unspent(this.spent)) {
      const key = `0x${o.note.asset.toString(16).padStart(40, "0")}`;
      const b = by.get(key);
      if (!b) continue; // an asset this app doesn't list
      b.total += o.note.value;
      b.notes.push(o);
    }
    return {
      syncedBlock: this.cursor?.syncedBlock ?? 0n,
      leafCount: this.scanner.tree.size,
      balances: [...by.values()],
      source: this.synced ? (this.fromIndexer ? "indexer" : "chain") : null,
      indexerError: this.indexerError,
      orders: [...this.scanner.orders()],
    };
  }

  // ---------------------------------------------------------------- shield (public deposit)

  /** Approve (if needed) and shield from the connected wallet. Only a hash of the note's private half is public. */
  async shield(evm: Connected, token: Address, amount: bigint, onStep: (s: string) => void): Promise<Hex> {
    const owner = evm.address;
    const allowance = await publicClient.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, DEPLOYMENT.pool] });
    if (allowance < amount) {
      onStep("Approve the exact amount in your wallet…");
      const h = await evm.client.writeContract({
        account: owner,
        chain: evm.client.chain,
        address: token,
        abi: erc20Abi,
        functionName: "approve",
        args: [DEPLOYMENT.pool, amount],
      });
      onStep("Waiting for the approval to confirm…");
      const r = await publicClient.waitForTransactionReceipt({ hash: h });
      if (r.status !== "success") throw new Error("approval reverted");
    }
    const rho = randomField();
    const { npk } = this.account.spend;
    const partial = partialCommitment(npk, rho, 0n);
    const note: Note = { npk, asset: assetField(token), value: amount, rho, policyHash: 0n };
    const cm = completeCommitment(partial, note.asset, amount);
    const sealed = sealOpening(this.account.kem.publicKey, note, cm);
    onStep("Confirm the deposit in your wallet…");
    const hash = await evm.client.writeContract({
      account: owner,
      chain: evm.client.chain,
      address: DEPLOYMENT.pool,
      abi: poolAbi,
      functionName: "shield",
      args: [token, amount, partial, bytesToHex(sealed)],
    });
    onStep("Waiting for the deposit to confirm…");
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error("shield reverted");
    onStep("Finding your new note…");
    await this.sync(r.blockNumber, onStep);
    return hash;
  }

  // ---------------------------------------------------------------- private spends

  /**
   * Pick at most two notes of `asset` that cover `need` (the circuit spends 2 inputs).
   * Prefers a single note; otherwise the two largest.
   */
  selectNotes(asset: Address, need: bigint): OwnedNote[] {
    const notes = this.state()
      .balances.find((b) => b.asset.toLowerCase() === asset.toLowerCase())
      ?.notes.filter((n) => n.note.policyHash === 0n && n.note.value > 0n)
      .sort((a, b) => (a.note.value === b.note.value ? 0 : a.note.value < b.note.value ? -1 : 1));
    if (!notes?.length) throw new Error("no private balance in this asset");
    const single = notes.find((n) => n.note.value >= need);
    if (single) return [single];
    const top = notes.slice(-2);
    if (top.length === 2 && top[0]!.note.value + top[1]!.note.value >= need) return top;
    const total = notes.reduce((s, n) => s + n.note.value, 0n);
    if (total >= need) throw new NeedsMergeError(notes.length);
    throw new Error("amount is more than your private balance");
  }

  /** Merge the two smallest notes of an asset into one, so larger spends fit in a single proof. */
  async merge(asset: Address, via: SubmitVia, onStep: (s: string) => void): Promise<Hex> {
    const notes = this.state()
      .balances.find((b) => b.asset.toLowerCase() === asset.toLowerCase())
      ?.notes.slice()
      .sort((a, b) => (a.note.value < b.note.value ? -1 : 1));
    if (!notes || notes.length < 2) throw new Error("nothing to merge");
    return this.spend({ kind: "merge", asset, amount: 0n, via, inputs: notes.slice(0, 2) }, onStep);
  }

  async relayerInfo(): Promise<RelayerInfo | null> {
    if (!RELAYER_URL) return null;
    const info = await getRelayerInfo(RELAYER_URL);
    const pools = (info.pools ?? [info.pool]).map((p) => p.toLowerCase());
    if (info.chainId !== DEPLOYMENT.chainId || !pools.includes(DEPLOYMENT.pool.toLowerCase())) {
      throw new Error("the relayer doesn't serve this pool");
    }
    return info;
  }

  async spend(req: SpendRequest, onStep: (s: string) => void): Promise<Hex> {
    const { spend: keys, kem } = this.account;
    const asset = assetField(req.asset);
    onStep("Syncing the pool…");
    await this.sync(undefined, onStep);

    // Who submits, and the fee that's bound into the proof.
    let relayer: Address = zeroAddress;
    let fee = 0n;
    let info: RelayerInfo | null = null;
    if (req.via.kind === "relayer") {
      onStep("Checking the relayer…");
      info = await this.relayerInfo();
      if (!info) throw new Error("no relayer configured");
      relayer = getAddress(info.relayer);
      fee = minFeeFor(info, req.asset);
    }

    // Outputs: what's sent (to someone, or out of the pool) and the change back to you.
    let recipientEvm: Address = zeroAddress;
    let publicOut = 0n;
    let toThem: Note | null = null;
    let theirKem: Uint8Array | null = null;
    if (req.kind === "withdraw") {
      if (!isAddress(req.to)) throw new Error("enter a valid 0x address to withdraw to");
      recipientEvm = getAddress(req.to);
      publicOut = req.amount;
    } else if (req.kind === "send") {
      const them = decodeAddress(req.to, KEY_SCOPE);
      toThem = { npk: them.npk, asset, value: req.amount, rho: randomField(), policyHash: 0n };
      theirKem = them.kemPublicKey;
    }

    const inputs = req.inputs ?? this.selectNotes(req.asset, req.amount + fee);
    const totalIn = inputs.reduce((s, n) => s + n.note.value, 0n);
    const sent = toThem ? toThem.value : 0n;
    if (totalIn < sent + publicOut + fee) throw new Error("selected notes don't cover the amount and fee");
    const change: Note = { npk: keys.npk, asset, value: totalIn - sent - publicOut - fee, rho: randomField(), policyHash: 0n };
    const blank = (): Note => ({ npk: keys.npk, asset, value: 0n, rho: randomField(), policyHash: 0n });
    const outputs: [Note, Note] = toThem ? [toThem, change] : [change, blank()];
    // Every output gets a ciphertext of the same size (zero-value ones included), so outputs look alike.
    const cts: [Uint8Array, Uint8Array] = [
      sealOpening(toThem ? theirKem! : kem.publicKey, outputs[0], noteCommitment(outputs[0])),
      sealOpening(kem.publicKey, outputs[1], noteCommitment(outputs[1])),
    ];
    const spendInputs: [{ note: Note; position: number }, { note: Note; position: number }] = [
      { note: inputs[0]!.note, position: inputs[0]!.position },
      inputs[1] ? { note: inputs[1].note, position: inputs[1].position } : { note: blank(), position: 0 },
    ];
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 30 * 60);

    const built = buildJoinsplit({
      keys,
      tree: this.scanner.tree,
      asset,
      inputs: spendInputs,
      outputs,
      publicOut,
      fee,
      ext: {
        chainId: BigInt(DEPLOYMENT.chainId),
        pool: DEPLOYMENT.pool,
        recipient: recipientEvm,
        relayer,
        deadline,
        encryptedOutputs: cts,
      },
    });

    onStep("Proving in your browser…");
    const proof = await prover.prove("joinsplit", built.inputs);
    const expected = publicInputsArray(built.public);
    if (proof.publicInputs.length !== expected.length || proof.publicInputs.some((x, i) => x !== expected[i])) {
      throw new Error("the proof's public inputs don't match the transaction");
    }
    onStep(`Proved in ${(proof.proveMs / 1000).toFixed(2)} s on ${proof.threads} thread${proof.threads === 1 ? "" : "s"}.`);

    const tx: RelayTransaction = {
      proof: bytesToHex(proof.proof),
      root: built.public.root,
      nullifiers: built.public.nullifiers,
      commitments: built.public.commitments,
      token: req.asset,
      publicOut,
      fee,
      recipient: recipientEvm,
      relayer,
      deadline,
      encryptedOutputs: [bytesToHex(cts[0]), bytesToHex(cts[1])],
    };

    let hash: Hex;
    if (req.via.kind === "relayer") {
      onStep("Sending through the relayer…");
      hash = (await relay(RELAYER_URL!, tx, DEPLOYMENT.pool)).txHash;
    } else {
      onStep("Confirm in your wallet. Note: this links your wallet to this spend…");
      const evm = req.via.evm;
      hash = await evm.client.writeContract({
        account: evm.address,
        chain: evm.client.chain,
        address: DEPLOYMENT.pool,
        abi: poolAbi,
        functionName: "transact",
        args: [
          {
            ...tx,
            nullifiers: [...tx.nullifiers],
            commitments: [...tx.commitments],
            encryptedOutputs: [...tx.encryptedOutputs],
          },
        ],
      });
    }
    onStep("Waiting for confirmation…");
    const r = await confirmed(hash, req.via.kind === "relayer" ? relayer : null);
    // A relayer could answer with some other transaction's hash: only accept the one that spent our nullifiers.
    if (!poolEvents(r).some((ev) => ev.eventName === "Transacted" && sameNullifiers(ev.args.nullifiers, built.public.nullifiers))) {
      throw new Error(`that transaction isn't this spend: ${hash}`);
    }
    await this.sync(r.blockNumber, onStep);
    return hash;
  }

  // ---------------------------------------------------------------- private swaps (Pool v2+)

  /** Price `amountIn` of `sell` in `buy` through the pool's Uniswap v4 route, with the relayer's fee. */
  async quote(sell: Address, buy: Address, amountIn: bigint, slippageBps: number): Promise<SwapQuote> {
    const pair = pairFor(sell, buy);
    if (!pair || !DEPLOYMENT.swap) throw new Error("this pool has no route for that pair");
    const info = await this.relayerInfo();
    if (!info) throw new Error("swaps are submitted by the relayer, and this build has none");
    const quoted = await quoteExactIn(publicClient, DEPLOYMENT.swap.quoter, pair.route, sell, amountIn);
    const minOut = minOutForSlippage(quoted, slippageBps);
    if (minOut <= 0n) throw new Error("the pool has no liquidity for this size");
    return {
      pair,
      sell: assetByAddress(sell)!,
      buy: assetByAddress(buy)!,
      amountIn,
      quoted,
      minOut,
      fee: minFeeFor(info, sell),
      slippageBps,
      at: Date.now(),
    };
  }

  /**
   * Swap privately: spend up to two notes of `sell`, trade `amountIn` on Uniswap v4 through the
   * Pool, and receive the output as a new note only you can open. Always via the relayer, so no
   * wallet of yours appears in the transaction. Fails (and spends nothing) if the output would be
   * below the quote's minimum.
   */
  async swap(q: SwapQuote, onStep: (s: string) => void): Promise<{ hash: Hex; amountOut: bigint }> {
    const { spend: keys } = this.account;
    const epoch = swapEpoch();
    onStep("Syncing the pool…");
    await this.sync(undefined, onStep);
    onStep("Checking the relayer and the price…");
    const info = await this.relayerInfo();
    if (!info) throw new Error("swaps are submitted by the relayer, and this build has none");
    const relayer = getAddress(info.relayer);
    const fee = minFeeFor(info, q.sell.address);
    if (fee > q.fee) throw new Error("the relayer's fee went up since your quote; get a new quote");
    const now = await quoteExactIn(publicClient, DEPLOYMENT.swap!.quoter, q.pair.route, q.sell.address, q.amountIn);
    if (now < q.minOut) throw new Error("the price moved past your slippage limit since the quote; get a new quote");

    const assetIn = assetField(q.sell.address);
    const inputs = this.selectNotes(q.sell.address, q.amountIn + fee);
    const pad: Note = { npk: keys.npk, asset: assetIn, value: 0n, rho: randomField(), policyHash: 0n };
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 10 * 60);
    const built = buildSwap({
      keys,
      tree: this.scanner.tree,
      assetIn,
      assetOut: assetField(q.buy.address),
      inputs: [inputs[0]!, inputs[1] ?? { note: pad, position: 0 }],
      amountIn: q.amountIn,
      minAmountOut: q.minOut,
      fee,
      route: hexToBytes(q.pair.route),
      epoch,
      ticketK: randomField(), // owner notes: any value; the ticket only rate-limits agent notes
      ext: { chainId: BigInt(DEPLOYMENT.chainId), pool: DEPLOYMENT.pool, relayer, deadline },
    });
    const p = built.public;
    const onchainExt = await publicClient.readContract({ address: DEPLOYMENT.pool, abi: poolAbi, functionName: "swapExtHash", args: [relayer, deadline] });
    if (onchainExt !== p.extHash) throw new Error("this app's swap encoding disagrees with the Pool; reload the app");

    onStep("Proving in your browser…");
    const proof = await prover.prove("swap", built.inputs);
    const expected = swapPublicInputsArray(p);
    if (proof.publicInputs.length !== expected.length || proof.publicInputs.some((x, i) => x !== expected[i])) {
      throw new Error("the proof's public inputs don't match the swap");
    }
    onStep(`Proved in ${(proof.proveMs / 1000).toFixed(2)} s on ${proof.threads} thread${proof.threads === 1 ? "" : "s"}.`);

    onStep("Sending through the relayer…");
    const { txHash: hash } = await relaySwap(
      RELAYER_URL!,
      {
        proof: bytesToHex(proof.proof),
        root: p.root,
        nullifiers: p.nullifiers,
        changeCommitment: p.changeCommitment,
        changeHint: p.changeHint,
        outPartial: p.outPartial,
        tokenIn: q.sell.address,
        tokenOut: q.buy.address,
        amountIn: q.amountIn,
        minAmountOut: q.minOut,
        fee,
        route: q.pair.route,
        epoch: p.epoch,
        ticket: p.ticket,
        relayer,
        deadline,
      },
      DEPLOYMENT.pool,
    );
    onStep("Waiting for confirmation…");
    const r = await confirmed(hash, relayer);
    let amountOut: bigint | null = null;
    for (const ev of poolEvents(r)) {
      if (ev.eventName === "Swapped" && sameNullifiers(ev.args.swap.nullifiers, p.nullifiers)) amountOut = ev.args.swap.amountOut;
    }
    if (amountOut === null) throw new Error(`that transaction isn't this swap: ${hash}`);
    await this.sync(r.blockNumber, onStep);
    return { hash, amountOut };
  }

  // ---------------------------------------------------------------- batch orders (Pool v3)

  /** The relayer, checked to run a batch solver for this pool, and the solver's X-Wing key. */
  private async solver(): Promise<{ info: RelayerInfo; relayer: Address; kemPublicKey: Uint8Array }> {
    if (!DEPLOYMENT.batch) throw new Error("this pool has no batch auctions");
    const info = await this.relayerInfo();
    if (!info) throw new Error("orders are placed by the relayer, and this build has none");
    const s = info.solver;
    if (!s || !s.pools.map((p) => p.toLowerCase()).includes(DEPLOYMENT.pool.toLowerCase())) {
      throw new Error("the relayer doesn't run a batch solver for this pool, so nobody would settle the order");
    }
    const kemPublicKey = hexToBytes(s.kemPublicKey);
    if (kemPublicKey.length !== XWING_PUBLIC_KEY_BYTES) throw new Error("the relayer's solver key is malformed");
    return { info, relayer: getAddress(info.relayer), kemPublicKey };
  }

  /**
   * Place a sealed batch order: sell `q.amountIn` for at least `q.minOut`, at the price every
   * order in the current 10-minute window gets. Its side, size and limit are sealed to the solver
   * (X-Wing); the chain only sees a commitment. Spends up to two notes; the change comes back.
   */
  async placeOrder(q: SwapQuote, onStep: (s: string) => void): Promise<{ hash: Hex; order: OwnedOrder | null }> {
    const { spend: keys } = this.account;
    const epoch = swapEpoch();
    onStep("Syncing the pool…");
    await this.sync(undefined, onStep);
    onStep("Checking the relayer's solver and the price…");
    const { info, relayer, kemPublicKey } = await this.solver();
    const fee = minFeeFor(info, q.sell.address);
    if (fee > q.fee) throw new Error("the solver's fee went up since your quote; get a new quote");
    if (q.amountIn >= MAX_ORDER_AMOUNT || q.minOut >= MAX_ORDER_AMOUNT) throw new Error("amount too large for an order");
    if (q.minOut <= 0n) throw new Error("the quote gives no usable limit for this size");

    const sell = q.sell.address.toLowerCase() as Address;
    const buy = q.buy.address.toLowerCase() as Address;
    const [tokenA, tokenB] = BigInt(sell) < BigInt(buy) ? [sell, buy] : [buy, sell];
    const inputs = this.selectNotes(q.sell.address, q.amountIn + fee);
    const pad: Note = { npk: keys.npk, asset: assetField(sell), value: 0n, rho: randomField(), policyHash: 0n };
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 10 * 60);
    const built = buildOrder({
      keys,
      tree: this.scanner.tree,
      tokenA: assetField(tokenA),
      tokenB: assetField(tokenB),
      side: sell === tokenB,
      amountIn: q.amountIn,
      minOut: q.minOut,
      fee,
      inputs: [inputs[0]!, inputs[1] ?? { note: pad, position: 0 }],
      route: hexToBytes(q.pair.route),
      epoch,
      ticketK: randomField(), // owner notes: any value; the ticket only rate-limits agent notes
      ext: { chainId: BigInt(DEPLOYMENT.chainId), pool: DEPLOYMENT.pool, deadline },
    });
    const p = built.public;
    const onchainExt = await publicClient.readContract({ address: DEPLOYMENT.pool, abi: poolAbi, functionName: "swapExtHash", args: [zeroAddress, deadline] });
    if (onchainExt !== p.extHash) throw new Error("this app's order encoding disagrees with the Pool; reload the app");

    onStep("Proving in your browser…");
    const proof = await prover.prove("order", built.inputs);
    const expected = orderPublicInputsArray(p);
    if (proof.publicInputs.length !== expected.length || proof.publicInputs.some((x, i) => x !== expected[i])) {
      throw new Error("the proof's public inputs don't match the order");
    }
    onStep(`Proved in ${(proof.proveMs / 1000).toFixed(2)} s on ${proof.threads} thread${proof.threads === 1 ? "" : "s"}.`);

    onStep("Sealing the order to the solver and sending it through the relayer…");
    const { txHash: hash } = await relayOrder(
      RELAYER_URL!,
      {
        proof: bytesToHex(proof.proof),
        root: p.root,
        nullifiers: p.nullifiers,
        changeCommitment: p.changeCommitment,
        changeHint: p.changeHint,
        orderCommitment: p.commitment,
        orderHint: p.hint,
        tokenA,
        tokenB,
        route: q.pair.route,
        epoch: p.epoch,
        ticket: p.ticket,
        deadline,
      },
      bytesToHex(sealOrderOpening(kemPublicKey, built.opening)),
      DEPLOYMENT.pool,
    );
    onStep("Waiting for confirmation…");
    const r = await confirmed(hash, relayer);
    if (!batchEvents(r).some((ev) => ev.eventName === "OrderPlaced" && ev.args.order.orderCommitment === p.commitment)) {
      throw new Error(`that transaction isn't this order: ${hash}`);
    }
    await this.sync(r.blockNumber, onStep);
    return { hash, order: this.scanner.orders().find((o) => o.commitment === p.commitment) ?? null };
  }

  /** Cancel an open order: an unpriced settlement of just its slot returns the amount and the fee. */
  async cancelOrder(o: OwnedOrder, onStep: (s: string) => void): Promise<Hex> {
    onStep("Syncing the pool…");
    await this.sync(undefined, onStep);
    const now = this.scanner.orders().find((x) => x.batchKey === o.batchKey && x.slot === o.slot);
    if (!now) throw new Error("that order isn't in this wallet");
    if (now.state !== "open") throw new Error(`that order is already ${now.state}`);
    const opening = orderOpeningOf(now);
    if (!opening) throw new Error("this order's fee can't be rebuilt from chain data, so it can't be cancelled here");
    const route = DEPLOYMENT.swap?.routes.find((x) => BigInt(keccak256(x)) === now.routeId);
    if (!route) throw new Error("that order's route isn't one this app knows");

    onStep("Reading the batch from the Pool…");
    const key = `0x${now.batchKey.toString(16).padStart(64, "0")}` as Hex;
    const [count, open] = await publicClient.readContract({ address: DEPLOYMENT.pool, abi: batchPoolAbi, functionName: "batches", args: [key] });
    const onChain = await Promise.all(
      Array.from({ length: Number(count) }, (_, i) =>
        publicClient.readContract({ address: DEPLOYMENT.pool, abi: batchPoolAbi, functionName: "orderAt", args: [key, BigInt(i)] }),
      ),
    );
    const view = batchOrdersView(Number(open), onChain);
    if (view[now.slot] !== now.commitment) throw new Error("that order was just settled or cancelled; refresh in a moment");
    const { relayer } = await this.solver();
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 10 * 60);
    const c = buildCancel({
      opening,
      slot: now.slot,
      orders: view,
      tokenA: now.tokenA,
      tokenB: now.tokenB,
      ext: { chainId: BigInt(DEPLOYMENT.chainId), pool: DEPLOYMENT.pool, relayer: zeroAddress, deadline },
    });

    onStep("Proving in your browser…");
    const proof = await prover.prove("batch", c.inputs);
    const expected = settlementPublicInputsArray(c.public);
    if (proof.publicInputs.length !== expected.length || proof.publicInputs.some((x, i) => x !== expected[i])) {
      throw new Error("the proof's public inputs don't match the cancel");
    }
    onStep(`Proved in ${(proof.proveMs / 1000).toFixed(2)} s on ${proof.threads} thread${proof.threads === 1 ? "" : "s"}.`);

    onStep("Sending through the relayer…");
    const addr = (x: bigint) => `0x${x.toString(16).padStart(40, "0")}` as Hex;
    const { txHash: hash } = await relayCancel(
      RELAYER_URL!,
      {
        proof: bytesToHex(proof.proof),
        tokenA: addr(now.tokenA),
        tokenB: addr(now.tokenB),
        route,
        window: now.window,
        filled: [0n, 0n],
        fees: [0n, 0n],
        sellA: false,
        delta: 0n,
        ammOut: 0n,
        outputs: c.public.outputs,
        relayer: zeroAddress,
        deadline,
      },
      DEPLOYMENT.pool,
    );
    onStep("Waiting for confirmation…");
    const r = await confirmed(hash, relayer);
    if (!batchEvents(r).some((ev) => ev.eventName === "BatchSettled" && BigInt(ev.args.batchKey) === now.batchKey)) {
      throw new Error(`that transaction isn't this cancel: ${hash}`);
    }
    await this.sync(r.blockNumber, onStep);
    return hash;
  }
}

/** When an order's batch closes (unix seconds): the end of its 10-minute window. */
export const batchClosesAt = (o: Pick<OwnedOrder, "window">): number => Number((o.window + 1n) * BATCH_WINDOW_SECONDS);

export interface SwapQuote {
  pair: SwapPair;
  sell: AssetMeta;
  buy: AssetMeta;
  amountIn: bigint;
  /** Output at the current pool price, before slippage. */
  quoted: bigint;
  /** The least the swap accepts; below this the Pool reverts and nothing is spent. */
  minOut: bigint;
  /** The relayer's fee, in the sell asset, on top of amountIn. */
  fee: bigint;
  slippageBps: number;
  at: number;
}

const DAY = 86_400;
/**
 * A swap proof is bound to the UTC day (its ticket epoch), and the Pool rejects any other day's.
 * Near midnight a proof might land on the wrong side, so don't start one then.
 */
export function swapEpoch(nowSeconds = Math.floor(Date.now() / 1000)): number {
  const t = nowSeconds % DAY;
  if (t > DAY - 180 || t < 60) throw new Error("swaps pause for a few minutes around 00:00 UTC (each proof is bound to the UTC day); try again shortly");
  return Math.floor(nowSeconds / DAY);
}

/** Wait for a receipt; if a relayer sent it, check it really came from that relayer. */
async function confirmed(hash: Hex, relayer: Address | null): Promise<TransactionReceipt> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("the relayer returned a malformed transaction hash");
  const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (r.status !== "success") throw new Error(`transaction reverted: ${hash}`);
  if (relayer && r.from.toLowerCase() !== relayer.toLowerCase()) throw new Error("the transaction was not sent by the relayer");
  return r;
}

function poolEvents(r: TransactionReceipt) {
  const pool = DEPLOYMENT.pool.toLowerCase();
  const out = [];
  for (const l of r.logs) {
    if (l.address.toLowerCase() !== pool) continue;
    try {
      out.push(decodeEventLog({ abi: poolAbi, data: l.data, topics: l.topics }));
    } catch {
      /* not a Pool event we know */
    }
  }
  return out;
}

function batchEvents(r: TransactionReceipt) {
  const pool = DEPLOYMENT.pool.toLowerCase();
  const out = [];
  for (const l of r.logs) {
    if (l.address.toLowerCase() !== pool) continue;
    try {
      out.push(decodeEventLog({ abi: batchPoolAbi, data: l.data, topics: l.topics }));
    } catch {
      /* not a BatchPool event we know */
    }
  }
  return out;
}

const sameNullifiers = (a: readonly bigint[], b: readonly bigint[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export type SubmitVia = { kind: "relayer" } | { kind: "wallet"; evm: Connected };

export type SpendRequest = {
  asset: Address;
  amount: bigint;
  via: SubmitVia;
  inputs?: OwnedNote[];
} & ({ kind: "withdraw"; to: string } | { kind: "send"; to: string } | { kind: "merge" });

export class NeedsMergeError extends Error {
  constructor(readonly noteCount: number) {
    super(`your balance is split across ${noteCount} notes and a spend can use two; merge notes first`);
  }
}
