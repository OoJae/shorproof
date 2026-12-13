/**
 * Quotes, private swaps, and (owner CLI only) funding and revoking agents. Every spend is proved
 * on this machine and submitted by the relayer, so no wallet of the user's appears on-chain.
 */
import { decodeEventLog, keccak256, type PublicClient, type TransactionReceipt } from "viem";
import {
  type AgentCredential,
  type Hex,
  type Note,
  type OwnedNote,
  type RelayerInfo,
  agentAccountFromCredential,
  agentPolicy,
  agentPolicyHash,
  assetField,
  BATCH_WINDOW_SECONDS,
  batchOrdersView,
  batchPoolAbi,
  buildCancel,
  buildJoinsplit,
  buildOrder,
  buildSwap,
  bytesToHex,
  MAX_ORDER_AMOUNT,
  orderOpeningOf,
  type OwnedOrder,
  relayCancel,
  relayOrder,
  SETTLE_PERIOD_SECONDS,
  sealOrderOpening,
  XWING_PUBLIC_KEY_BYTES,
  getRelayerInfo,
  hexToBytes,
  minFeeFor,
  minOutForSlippage,
  noteCommitment,
  paramsHash,
  poolAbi,
  quoteExactIn,
  randomField,
  relay,
  relaySwap,
  sealOpening,
} from "@shorproof/sdk";
import { formatAmount } from "./amounts";
import {
  type Asset,
  type Route,
  type ServerConfig,
  assetBySymbol,
  autoApproveDailyLimit,
  autoApproveLimit,
  DEFAULT_SLIPPAGE_BPS,
  feeWithinCap,
  routeFor,
} from "./config";
import { AutoApproveLedger } from "./ledger";
import { checkAgentSwap } from "./policyCheck";
import type { Prover } from "./prover";
import { untrusted, UserFacingError } from "./untrusted";
import { PoolWallet, selectInputs } from "./wallet";

const ZERO: Hex = "0x0000000000000000000000000000000000000000";
const DAY = 86_400;
/** Refuse to start a swap this close before 00:00 UTC: the epoch is a public input of the proof. */
export const DAY_END_GUARD_SECONDS = 180;
/** ...or this soon after it, in case this machine's clock runs ahead of the chain's. */
export const DAY_START_GUARD_SECONDS = 60;
const DEADLINE_SECONDS = 600;
/** revokeAgent passes over the agent's notes at most this many times. */
const REVOKE_ROUNDS = 4;

export interface SwapSummary {
  sell: string;
  buy: string;
  amountIn: string;
  expectedOut: string;
  minimumOut: string;
  relayerFee: string;
  route: string;
}

/** Asks the human. Resolves true only on an explicit yes. */
export type Approve = (s: SwapSummary) => Promise<boolean>;

export interface SwapResult extends SwapSummary {
  received: string;
  tx: Hex;
  explorer: string;
  proveMs: number;
}

/** A batch order before it is placed (what the human approves). */
export interface OrderSummary {
  sell: string;
  buy: string;
  amountIn: string;
  /** The order's limit: it fills at the batch price only if that gives at least this. */
  limit: string;
  /** What the AMM alone would give right now (the batch price is usually at least this). */
  indicativeOut: string;
  /** Paid to the solver only if the order fills or its limit is out of reach; a cancel refunds it. */
  solverFee: string;
  route: string;
  /** When the batch it joins closes (UTC); it settles within the hour after. */
  batchClosesAt: string;
}

export type ApproveOrder = (s: OrderSummary) => Promise<boolean>;

/** One of this key's batch orders, as list_orders shows it. */
export interface OrderView {
  id: string;
  state: OwnedOrder["state"];
  sell: string;
  buy: string;
  amountIn: string;
  limit: string;
  solverFee: string;
  batchClosesAt: string;
  /** After this, an open order can only be cancelled (free). */
  settleBy: string;
  received?: string;
}

export interface TraderDeps {
  config: ServerConfig;
  client: PublicClient;
  prover: Prover;
  /** Unix seconds (tests pin it). */
  now?: () => number;
  /** Auto-approved sells over the last 24 hours (default: the file next to the config). */
  ledger?: AutoApproveLedger;
}

export class Trader {
  private info: { at: number; value: RelayerInfo } | null = null;
  private readonly now: () => number;
  private readonly ledger: AutoApproveLedger;

  /**
   * @param agent the agent's credential in agent mode; absent in owner mode.
   */
  constructor(
    private readonly deps: TraderDeps,
    readonly wallet: PoolWallet,
    readonly agent?: AgentCredential,
  ) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    this.ledger = deps.ledger ?? new AutoApproveLedger(deps.config.ledgerPath, this.now);
  }

  get config(): ServerConfig {
    return this.deps.config;
  }

  async relayerInfo(): Promise<RelayerInfo> {
    if (this.info && this.now() - this.info.at < 60) return this.info.value;
    let info: RelayerInfo;
    try {
      info = await getRelayerInfo(this.config.relayerUrl);
    } catch (e) {
      throw new UserFacingError(`the relayer is unreachable (${untrusted("relayer", e instanceof Error ? e.message : e)})`);
    }
    const pools = (info.pools ?? [info.pool]).map((p) => String(p).toLowerCase());
    if (info.chainId !== this.config.chainId || !pools.includes(this.config.pool)) {
      throw new UserFacingError("the configured relayer doesn't serve this pool");
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(info.relayer)) throw new UserFacingError("the relayer reported a malformed address");
    this.info = { at: this.now(), value: info };
    return info;
  }

  pair(sellSymbol: string, buySymbol: string): { sell: Asset; buy: Asset; route: Route } {
    const sell = assetBySymbol(this.config, sellSymbol);
    const buy = assetBySymbol(this.config, buySymbol);
    if (!sell || !buy) throw new UserFacingError("unknown token symbol");
    if (sell.token === buy.token) throw new UserFacingError("sell and buy must be different tokens");
    const route = routeFor(this.config, sell.token, buy.token);
    if (!route) {
      throw new UserFacingError(`no pool trades ${sell.symbol} for ${buy.symbol}; available pairs: ${this.config.routes.map((r) => r.name).join(", ")}`);
    }
    return { sell, buy, route };
  }

  slippage(bps: number | undefined): number {
    const b = bps ?? Math.min(DEFAULT_SLIPPAGE_BPS, this.config.maxSlippageBps);
    if (!Number.isInteger(b) || b < 1 || b > this.config.maxSlippageBps) {
      throw new UserFacingError(`slippage must be 1 to ${this.config.maxSlippageBps} basis points (the configured maximum)`);
    }
    return b;
  }

  async quote(sellSymbol: string, buySymbol: string, amountIn: bigint, slippageBps?: number): Promise<SwapSummary & { needsApproval: boolean }> {
    const { sell, buy, route } = this.pair(sellSymbol, buySymbol);
    const bps = this.slippage(slippageBps);
    const info = await this.relayerInfo();
    let quoted: bigint;
    try {
      quoted = await quoteExactIn(this.deps.client, this.config.quoter, route.bytes, sell.token, amountIn);
    } catch (e) {
      throw new UserFacingError(`no quote (${untrusted("quoter", e instanceof Error ? e.message.split("\n")[0] : e)})`);
    }
    const fee = minFeeFor(info, sell.token);
    this.checkFee(fee, amountIn, sell);
    return {
      ...this.summary(sell, buy, route, amountIn, quoted, minOutForSlippage(quoted, bps), fee),
      needsApproval: !this.autoApproved(sell.symbol, amountIn + fee),
    };
  }

  /** Refuse a relayer fee above the configured share of what the spend moves. */
  private checkFee(fee: bigint, amount: bigint, asset: Asset): void {
    if (!feeWithinCap(this.config, fee, amount)) {
      throw new UserFacingError(
        `the relayer asks a fee of ${formatAmount(fee, asset.decimals)} ${asset.symbol}, more than the configured maximum ` +
          `(${this.config.maxFeeBps / 100}% of ${formatAmount(amount, asset.decimals)} ${asset.symbol}); nothing was sent`,
      );
    }
  }

  /** A sell (amount + fee) goes through without a human only under both the per-swap and the 24-hour limit. */
  private autoApproved(symbol: string, total: bigint): boolean {
    if (total > autoApproveLimit(this.config, symbol)) return false;
    return this.ledger.spent(symbol) + total <= autoApproveDailyLimit(this.config, symbol);
  }

  private summary(sell: Asset, buy: Asset, route: Route, amountIn: bigint, quoted: bigint, minOut: bigint, fee: bigint): SwapSummary {
    return {
      sell: sell.symbol,
      buy: buy.symbol,
      amountIn: `${formatAmount(amountIn, sell.decimals)} ${sell.symbol}`,
      expectedOut: `${formatAmount(quoted, buy.decimals)} ${buy.symbol}`,
      minimumOut: `${formatAmount(minOut, buy.decimals)} ${buy.symbol}`,
      relayerFee: `${formatAmount(fee, sell.decimals)} ${sell.symbol}`,
      route: route.name,
    };
  }

  private epochGuard(): number {
    const t = this.now();
    if (t % DAY > DAY - DAY_END_GUARD_SECONDS || t % DAY < DAY_START_GUARD_SECONDS) {
      throw new UserFacingError("too close to 00:00 UTC (a swap is bound to the UTC day); try again in a few minutes");
    }
    return Math.floor(t / DAY);
  }

  /** A private swap of `amountIn` of `sellSymbol`, after the human approves if above the auto-approve limit. */
  swap(sellSymbol: string, buySymbol: string, amountIn: bigint, slippageBps: number | undefined, approve: Approve): Promise<SwapResult> {
    return this.wallet.exclusive(async () => {
      const { sell, buy, route } = this.pair(sellSymbol, buySymbol);
      const bps = this.slippage(slippageBps);
      const epoch = this.epochGuard();
      const info = await this.relayerInfo();
      const relayer = info.relayer.toLowerCase() as Hex;
      const fee = minFeeFor(info, sell.token);
      this.checkFee(fee, amountIn, sell);

      await this.wallet.sync();
      const inputs = selectInputs(this.wallet.spendable(sell.token), amountIn + fee);
      if (!inputs) {
        const have = this.wallet.spendable(sell.token).reduce((s, o) => s + o.note.value, 0n);
        throw new UserFacingError(
          `not enough private ${sell.symbol} in at most two notes: need ${formatAmount(amountIn + fee)} (including the relayer fee), have ${formatAmount(have)}`,
        );
      }

      let ticketK = randomField();
      if (this.agent) {
        const v = checkAgentSwap(
          { policy: this.agent.policy, nk: this.wallet.account.spend.nk, usedTickets: this.wallet.usedTickets },
          { tokenIn: sell.token, tokenOut: buy.token, amountIn, fee, route: route.bytes, epoch },
        );
        if (!v.ok) throw new UserFacingError(v.reason);
        ticketK = v.ticketK;
      }

      let quoted: bigint;
      try {
        quoted = await quoteExactIn(this.deps.client, this.config.quoter, route.bytes, sell.token, amountIn);
      } catch (e) {
        throw new UserFacingError(`no quote (${untrusted("quoter", e instanceof Error ? e.message.split("\n")[0] : e)})`);
      }
      const minAmountOut = minOutForSlippage(quoted, bps);
      if (minAmountOut <= 0n) throw new UserFacingError("the quote is zero; the pool has no liquidity for this size");
      const summary = this.summary(sell, buy, route, amountIn, quoted, minAmountOut, fee);
      const auto = this.autoApproved(sell.symbol, amountIn + fee);
      if (!auto && !(await approve(summary))) {
        throw new UserFacingError("the swap was not approved, so nothing was sent");
      }
      if (this.epochGuard() !== epoch) throw new UserFacingError("the UTC day changed while waiting; nothing was sent, try again");

      const deadline = BigInt(this.now() + DEADLINE_SECONDS);
      const pad: Note = { npk: this.wallet.account.spend.npk, asset: assetField(sell.token), value: 0n, rho: randomField(), policyHash: this.wallet.policyHash };
      const two: [OwnedNote | { note: Note; position: number }, OwnedNote | { note: Note; position: number }] = [inputs[0]!, inputs[1] ?? { note: pad, position: 0 }];
      const built = buildSwap({
        keys: this.wallet.account.spend,
        tree: this.wallet.tree,
        assetIn: assetField(sell.token),
        assetOut: assetField(buy.token),
        inputs: two,
        amountIn,
        minAmountOut,
        fee,
        route: hexToBytes(route.bytes),
        epoch,
        ticketK,
        agent: this.agent ? { ownerNpk: this.agent.ownerNpk, policy: agentPolicy(this.agent.policy) } : undefined,
        ext: { chainId: BigInt(this.config.chainId), pool: this.config.pool, relayer, deadline },
      });
      const p = built.public;
      const onchainExt = await this.deps.client.readContract({ address: this.config.pool, abi: poolAbi, functionName: "swapExtHash", args: [relayer, deadline] });
      if (onchainExt !== p.extHash) throw new UserFacingError("this server's swap encoding disagrees with the Pool; update shorproof-mcp");

      const { proof, ms } = await this.deps.prover.prove("swap", built.inputs);
      const unrecord = auto ? this.ledger.record(sell.symbol, amountIn + fee) : undefined;
      let txHash: Hex;
      try {
        const res = await relaySwap(
          this.config.relayerUrl,
          {
            proof,
            root: p.root,
            nullifiers: p.nullifiers,
            changeCommitment: p.changeCommitment,
            changeHint: p.changeHint,
            outPartial: p.outPartial,
            tokenIn: sell.token,
            tokenOut: buy.token,
            amountIn,
            minAmountOut,
            fee,
            route: route.bytes,
            epoch: p.epoch,
            ticket: p.ticket,
            relayer,
            deadline,
          },
          this.config.pool,
        );
        txHash = res.txHash;
      } catch (e) {
        unrecord?.();
        throw new UserFacingError(`the relayer refused the swap; nothing was spent (${untrusted("relayer", e instanceof Error ? e.message : e)})`);
      }
      let amountOut: bigint;
      let r: TransactionReceipt;
      try {
        r = await this.receipt(txHash, relayer);
        amountOut = swappedOut(r, this.config.pool, p.nullifiers);
      } catch (e) {
        throw this.afterSubmit(e, txHash);
      }
      await this.wallet.sync(r.blockNumber).catch(() => undefined);
      return {
        ...summary,
        received: `${formatAmount(amountOut, buy.decimals)} ${buy.symbol}`,
        tx: txHash,
        explorer: `${this.config.explorer}/tx/${txHash}`,
        proveMs: ms,
      };
    });
  }

  /** After the relayer accepted: the spend may have landed, so say so instead of inviting a retry. */
  private afterSubmit(e: unknown, txHash: Hex): UserFacingError {
    const why = e instanceof UserFacingError ? e.message : untrusted("RPC", e instanceof Error ? e.message.split("\n")[0] : e);
    return new UserFacingError(
      `the relayer reported sending this as ${this.config.explorer}/tx/${txHash}, but it couldn't be confirmed (${why}). ` +
        `It may still execute: check get_private_balance before trying again.`,
    );
  }

  private async receipt(hash: Hex, relayer: Hex): Promise<TransactionReceipt> {
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new UserFacingError("the relayer returned a malformed transaction hash");
    const r = await this.deps.client.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (r.status !== "success") throw new UserFacingError(`the transaction reverted: ${this.config.explorer}/tx/${hash}`);
    if (r.from.toLowerCase() !== relayer) throw new UserFacingError("the transaction was not sent by the relayer");
    return r;
  }

  // ---------------------------------------------------------------- batch orders (Pool v3)

  private requireBatch(): void {
    if (!this.config.batch) throw new UserFacingError("this pool has no batch auctions (they are on Pool v3; set \"pool\": \"v3\" in the config)");
  }

  private orderView(o: OwnedOrder): OrderView {
    const tokenIn = o.side ? o.tokenB : o.tokenA;
    const tokenOut = o.side ? o.tokenA : o.tokenB;
    const asset = (t: bigint) => this.config.assets.find((a) => assetField(a.token) === t);
    const ain = asset(tokenIn);
    const aout = asset(tokenOut);
    const fmt = (v: bigint, a: Asset | undefined) => `${formatAmount(v, a?.decimals ?? 18)} ${a?.symbol ?? "unlisted"}`;
    const closes = (o.window + 1n) * BATCH_WINDOW_SECONDS;
    return {
      id: orderId(o),
      state: o.state,
      sell: ain?.symbol ?? "unlisted",
      buy: aout?.symbol ?? "unlisted",
      amountIn: fmt(o.amountIn, ain),
      limit: fmt(o.minOut, aout),
      solverFee: o.fee === null ? "unknown" : fmt(o.fee, ain),
      batchClosesAt: new Date(Number(closes) * 1000).toISOString(),
      settleBy: new Date(Number(closes + SETTLE_PERIOD_SECONDS) * 1000).toISOString(),
      ...(o.output ? { received: fmt(o.output.note.value, asset(o.output.note.asset)) } : {}),
    };
  }

  /** This key's batch orders, newest last. */
  listOrders(): Promise<OrderView[]> {
    this.requireBatch();
    return this.wallet.exclusive(async () => {
      await this.wallet.sync();
      return this.wallet.orders().map((o) => this.orderView(o));
    });
  }

  /**
   * Place a batch order: sell `amountIn` of `sellSymbol` for at least the quote less `slippageBps`.
   * Only the solver learns the terms, sealed to its X-Wing key; the chain sees a commitment.
   */
  placeOrder(
    sellSymbol: string,
    buySymbol: string,
    amountIn: bigint,
    slippageBps: number | undefined,
    approve: ApproveOrder,
  ): Promise<OrderView & { tx: Hex; explorer: string; proveMs: number }> {
    this.requireBatch();
    return this.wallet.exclusive(async () => {
      const { sell, buy, route } = this.pair(sellSymbol, buySymbol);
      const bps = this.slippage(slippageBps);
      const epoch = this.epochGuard();
      const info = await this.relayerInfo();
      const relayer = info.relayer.toLowerCase() as Hex;
      const solver = info.solver;
      if (!solver || !solver.pools.map((p) => String(p).toLowerCase()).includes(this.config.pool)) {
        throw new UserFacingError("the relayer doesn't run a batch solver for this pool, so nobody would settle the order");
      }
      const solverKey = hexToBytes(solver.kemPublicKey);
      if (solverKey.length !== XWING_PUBLIC_KEY_BYTES) throw new UserFacingError("the relayer's solver key is malformed");
      if (amountIn >= MAX_ORDER_AMOUNT) throw new UserFacingError("amount too large for an order");
      const fee = minFeeFor(info, sell.token);
      this.checkFee(fee, amountIn, sell);

      await this.wallet.sync();
      const inputs = selectInputs(this.wallet.spendable(sell.token), amountIn + fee);
      if (!inputs) {
        const have = this.wallet.spendable(sell.token).reduce((s, o) => s + o.note.value, 0n);
        throw new UserFacingError(
          `not enough private ${sell.symbol} in at most two notes: need ${formatAmount(amountIn + fee)} (including the solver fee), have ${formatAmount(have)}`,
        );
      }
      let ticketK = randomField();
      if (this.agent) {
        // The order circuit enforces the same policy as a swap: tokens, route, size, fee, tickets.
        const v = checkAgentSwap(
          { policy: this.agent.policy, nk: this.wallet.account.spend.nk, usedTickets: this.wallet.usedTickets },
          { tokenIn: sell.token, tokenOut: buy.token, amountIn, fee, route: route.bytes, epoch },
        );
        if (!v.ok) throw new UserFacingError(v.reason);
        ticketK = v.ticketK;
      }

      let quoted: bigint;
      try {
        quoted = await quoteExactIn(this.deps.client, this.config.quoter, route.bytes, sell.token, amountIn);
      } catch (e) {
        throw new UserFacingError(`no quote (${untrusted("quoter", e instanceof Error ? e.message.split("\n")[0] : e)})`);
      }
      const minOut = minOutForSlippage(quoted, bps);
      if (minOut <= 0n || minOut >= MAX_ORDER_AMOUNT) throw new UserFacingError("the quote gives no usable limit for this size");
      const [tokenA, tokenB] = BigInt(sell.token) < BigInt(buy.token) ? [sell.token, buy.token] : [buy.token, sell.token];
      const side = sell.token === tokenB;
      const closes = (BigInt(this.now()) / BATCH_WINDOW_SECONDS + 1n) * BATCH_WINDOW_SECONDS;
      const summary: OrderSummary = {
        sell: sell.symbol,
        buy: buy.symbol,
        amountIn: `${formatAmount(amountIn, sell.decimals)} ${sell.symbol}`,
        limit: `${formatAmount(minOut, buy.decimals)} ${buy.symbol}`,
        indicativeOut: `${formatAmount(quoted, buy.decimals)} ${buy.symbol}`,
        solverFee: `${formatAmount(fee, sell.decimals)} ${sell.symbol}`,
        route: route.name,
        batchClosesAt: new Date(Number(closes) * 1000).toISOString(),
      };
      const auto = this.autoApproved(sell.symbol, amountIn + fee);
      if (!auto && !(await approve(summary))) throw new UserFacingError("the order was not approved, so nothing was sent");
      if (this.epochGuard() !== epoch) throw new UserFacingError("the UTC day changed while waiting; nothing was sent, try again");

      const deadline = BigInt(this.now() + DEADLINE_SECONDS);
      const pad: Note = { npk: this.wallet.account.spend.npk, asset: assetField(sell.token), value: 0n, rho: randomField(), policyHash: this.wallet.policyHash };
      const built = buildOrder({
        keys: this.wallet.account.spend,
        tree: this.wallet.tree,
        tokenA: assetField(tokenA),
        tokenB: assetField(tokenB),
        side,
        amountIn,
        minOut,
        fee,
        inputs: [inputs[0]!, inputs[1] ?? { note: pad, position: 0 }],
        route: hexToBytes(route.bytes),
        epoch,
        ticketK,
        agent: this.agent ? { ownerNpk: this.agent.ownerNpk, policy: agentPolicy(this.agent.policy) } : undefined,
        ext: { chainId: BigInt(this.config.chainId), pool: this.config.pool, deadline },
      });
      const p = built.public;
      const onchainExt = await this.deps.client.readContract({ address: this.config.pool, abi: poolAbi, functionName: "swapExtHash", args: [ZERO, deadline] });
      if (onchainExt !== p.extHash) throw new UserFacingError("this server's order encoding disagrees with the Pool; update shorproof-mcp");

      const { proof, ms } = await this.deps.prover.prove("order", built.inputs);
      const sealed = bytesToHex(sealOrderOpening(solverKey, built.opening));
      const unrecord = auto ? this.ledger.record(sell.symbol, amountIn + fee) : undefined;
      let txHash: Hex;
      try {
        const res = await relayOrder(
          this.config.relayerUrl,
          {
            proof,
            root: p.root,
            nullifiers: p.nullifiers,
            changeCommitment: p.changeCommitment,
            changeHint: p.changeHint,
            orderCommitment: p.commitment,
            orderHint: p.hint,
            tokenA,
            tokenB,
            route: route.bytes,
            epoch: p.epoch,
            ticket: p.ticket,
            deadline,
          },
          sealed,
          this.config.pool,
        );
        txHash = res.txHash;
      } catch (e) {
        unrecord?.();
        throw new UserFacingError(`the relayer refused the order; nothing was spent (${untrusted("relayer", e instanceof Error ? e.message : e)})`);
      }
      let r: TransactionReceipt;
      try {
        r = await this.receipt(txHash, relayer);
        if (!batchEvents(r, this.config.pool).some((ev) => ev.eventName === "OrderPlaced" && ev.args.order.orderCommitment === p.commitment)) {
          throw new UserFacingError("that transaction isn't this order (no OrderPlaced event with its commitment)");
        }
      } catch (e) {
        throw this.afterSubmit(e, txHash);
      }
      await this.wallet.sync(r.blockNumber).catch(() => undefined);
      const mine = this.wallet.orders().find((o) => o.commitment === p.commitment);
      const view = mine ? this.orderView(mine) : { ...summary, id: "unknown (sync to see it)", state: "open" as const, settleBy: "" };
      return { ...(view as OrderView), tx: txHash, explorer: `${this.config.explorer}/tx/${txHash}`, proveMs: ms };
    });
  }

  /** Cancel an open order: an unpriced settlement of just this slot returns amount + fee. */
  cancelOrder(id: string): Promise<OrderView & { tx: Hex; explorer: string; proveMs: number }> {
    this.requireBatch();
    return this.wallet.exclusive(async () => {
      await this.wallet.sync();
      const o = this.wallet.orders().find((x) => orderId(x) === id);
      if (!o) throw new UserFacingError("no order with that id; call list_orders");
      if (o.state !== "open") throw new UserFacingError(`that order is already ${o.state}`);
      const opening = orderOpeningOf(o);
      if (!opening) throw new UserFacingError("this order's fee can't be rebuilt from chain data (it spent a note this key never saw), so it can't be cancelled here");
      const route = this.config.routes.find((r) => BigInt(keccak256(r.bytes)) === o.routeId);
      if (!route) throw new UserFacingError("that order's route isn't one this server knows");
      const key = `0x${o.batchKey.toString(16).padStart(64, "0")}` as Hex;
      const [count, open] = await this.deps.client.readContract({ address: this.config.pool, abi: batchPoolAbi, functionName: "batches", args: [key] });
      const onChain = await Promise.all(
        Array.from({ length: Number(count) }, (_, i) =>
          this.deps.client.readContract({ address: this.config.pool, abi: batchPoolAbi, functionName: "orderAt", args: [key, BigInt(i)] }),
        ),
      );
      const view = batchOrdersView(Number(open), onChain);
      if (view[o.slot] !== o.commitment) throw new UserFacingError("that order was just settled or cancelled; call list_orders again in a moment");
      const info = await this.relayerInfo();
      const relayer = info.relayer.toLowerCase() as Hex;
      const deadline = BigInt(this.now() + DEADLINE_SECONDS);
      const c = buildCancel({
        opening,
        slot: o.slot,
        orders: view,
        tokenA: o.tokenA,
        tokenB: o.tokenB,
        ext: { chainId: BigInt(this.config.chainId), pool: this.config.pool, relayer: ZERO, deadline },
      });
      const { proof, ms } = await this.deps.prover.prove("batch", c.inputs);
      const hexAddr = (x: bigint) => `0x${x.toString(16).padStart(40, "0")}` as Hex;
      let txHash: Hex;
      try {
        const res = await relayCancel(
          this.config.relayerUrl,
          {
            proof,
            tokenA: hexAddr(o.tokenA),
            tokenB: hexAddr(o.tokenB),
            route: route.bytes,
            window: o.window,
            filled: [0n, 0n],
            fees: [0n, 0n],
            sellA: false,
            delta: 0n,
            ammOut: 0n,
            outputs: c.public.outputs,
            relayer: ZERO,
            deadline,
          },
          this.config.pool,
        );
        txHash = res.txHash;
      } catch (e) {
        throw new UserFacingError(`the relayer refused the cancel; nothing changed (${untrusted("relayer", e instanceof Error ? e.message : e)})`);
      }
      let r: TransactionReceipt;
      try {
        r = await this.receipt(txHash, relayer);
        if (!batchEvents(r, this.config.pool).some((ev) => ev.eventName === "BatchSettled" && BigInt(ev.args.batchKey) === o.batchKey)) {
          throw new UserFacingError("that transaction isn't this cancel (no BatchSettled event for its batch)");
        }
      } catch (e) {
        throw this.afterSubmit(e, txHash);
      }
      await this.wallet.sync(r.blockNumber).catch(() => undefined);
      const now = this.wallet.orders().find((x) => orderId(x) === id) ?? o;
      return { ...this.orderView(now), tx: txHash, explorer: `${this.config.explorer}/tx/${txHash}`, proveMs: ms };
    });
  }

  // ---------------------------------------------------------------- owner-only (CLI)

  /** Owner: move `amount` of `token` into a policy note for the agent in `credential`. */
  fundAgent(credential: AgentCredential, symbol: string, amount: bigint): Promise<{ tx: Hex; explorer: string; proveMs: number; fee: string }> {
    if (this.agent) throw new Error("only the owner can fund an agent");
    return this.wallet.exclusive(async () => {
      const asset = assetBySymbol(this.config, symbol);
      if (!asset) throw new UserFacingError("unknown token symbol");
      if (!credential.policy.assets.some((a) => a.token.toLowerCase() === asset.token)) {
        throw new UserFacingError(`the agent's policy doesn't include ${symbol}, so it could never use these funds`);
      }
      const agent = agentAccountFromCredential(credential);
      const info = await this.relayerInfo();
      const fee = minFeeFor(info, asset.token);
      this.checkFee(fee, amount, asset);
      await this.wallet.sync();
      const inputs = selectInputs(this.wallet.spendable(asset.token), amount + fee);
      if (!inputs) throw new UserFacingError(`not enough private ${symbol} in at most two notes (need ${formatAmount(amount + fee)} including the fee)`);
      const total = inputs.reduce((s, o) => s + o.note.value, 0n);
      const owner = this.wallet.account;
      const toAgent: Note = { npk: agent.spend.npk, asset: assetField(asset.token), value: amount, rho: randomField(), policyHash: agentPolicyHash(credential) };
      const rest: Note = { npk: owner.spend.npk, asset: assetField(asset.token), value: total - amount - fee, rho: randomField(), policyHash: 0n };
      const r = await this.joinsplit(owner.spend, this.wallet, asset.token, inputs, [toAgent, rest], [agent.kem.publicKey, owner.kem.publicKey], fee);
      return { ...r, fee: `${formatAmount(fee, asset.decimals)} ${asset.symbol}` };
    });
  }

  /**
   * Owner: move every note of the agent's back to plain owner notes (one joinsplit per pair of
   * notes per token). The agent's key can't follow: the owner's authorisation is in the proof.
   * Repeats until a fresh sync finds nothing worth moving, so an agent swap that lands meanwhile
   * (in flight, or a leaked key racing the owner) is swept up too. Reports anything left behind.
   */
  revokeAgent(credential: AgentCredential, ownerSk: bigint): Promise<{ moved: string[]; txs: Hex[]; left: string[] }> {
    if (this.agent) throw new Error("only the owner can revoke an agent");
    return this.wallet.exclusive(async () => {
      const agentAcct = agentAccountFromCredential(credential);
      const agentWallet = new PoolWallet(agentAcct, this.deps.client, this.config.pool, this.config.deployBlock, agentPolicyHash(credential), this.config.batch);
      const owner = this.wallet.account;
      const moved: string[] = [];
      const txs: Hex[] = [];
      const left = new Map<string, string>();
      for (let round = 0; round < REVOKE_ROUNDS; round++) {
        await agentWallet.sync();
        const info = await this.relayerInfo();
        left.clear();
        let progressed = false;
        for (const asset of this.config.assets) {
          const fee = minFeeFor(info, asset.token);
          let notes = agentWallet.spendable(asset.token).filter((o) => o.note.value > 0n);
          while (notes.length) {
            const pair = notes.slice(0, 2);
            notes = notes.slice(2);
            const total = pair.reduce((s, o) => s + o.note.value, 0n);
            const what = `${formatAmount(total, asset.decimals)} ${asset.symbol}`;
            if (total <= fee || !feeWithinCap(this.config, fee, total)) {
              left.set(`${asset.symbol}:${pair.map((o) => o.position).join(",")}`, `${what} (the relayer fee ${formatAmount(fee, asset.decimals)} is too large a share)`);
              continue;
            }
            const back: Note = { npk: owner.spend.npk, asset: assetField(asset.token), value: total - fee, rho: randomField(), policyHash: 0n };
            const dummy: Note = { npk: owner.spend.npk, asset: assetField(asset.token), value: 0n, rho: randomField(), policyHash: 0n };
            try {
              const r = await this.joinsplit(agentAcct.spend, agentWallet, asset.token, pair, [back, dummy], [owner.kem.publicKey, owner.kem.publicKey], fee, {
                ownerSk,
                paramsHash: paramsHash(agentPolicy(credential.policy)),
              });
              moved.push(`${formatAmount(total - fee, asset.decimals)} ${asset.symbol}`);
              txs.push(r.tx);
              progressed = true;
            } catch (e) {
              // e.g. the agent spent one of these notes meanwhile: resync and try again next round.
              left.set(`${asset.symbol}:${pair.map((o) => o.position).join(",")}`, `${what} (${e instanceof Error ? e.message : String(e)})`);
            }
          }
        }
        if (!progressed) break;
      }
      await this.wallet.sync().catch(() => undefined);
      return { moved, txs, left: [...left.values()] };
    });
  }

  private async joinsplit(
    keys: PoolWallet["account"]["spend"],
    from: PoolWallet,
    token: Hex,
    inputs: OwnedNote[],
    outputs: [Note, Note],
    sealTo: [Uint8Array, Uint8Array],
    fee: bigint,
    owner?: { ownerSk: bigint; paramsHash: bigint },
  ): Promise<{ tx: Hex; explorer: string; proveMs: number }> {
    const info = await this.relayerInfo();
    const relayer = info.relayer.toLowerCase() as Hex;
    const cts: [Uint8Array, Uint8Array] = [
      sealOpening(sealTo[0], outputs[0], noteCommitment(outputs[0])),
      sealOpening(sealTo[1], outputs[1], noteCommitment(outputs[1])),
    ];
    const deadline = BigInt(this.now() + DEADLINE_SECONDS);
    const pad: Note = { npk: keys.npk, asset: assetField(token), value: 0n, rho: randomField(), policyHash: inputs[0]!.note.policyHash };
    const built = buildJoinsplit({
      keys,
      tree: from.tree,
      asset: assetField(token),
      inputs: [inputs[0]!, inputs[1] ?? { note: pad, position: 0 }],
      outputs,
      publicOut: 0n,
      fee,
      ext: { chainId: BigInt(this.config.chainId), pool: this.config.pool, recipient: ZERO, relayer, deadline, encryptedOutputs: cts },
      owner,
    });
    const { proof, ms } = await this.deps.prover.prove("joinsplit", built.inputs);
    const p = built.public;
    let txHash: Hex;
    try {
      const res = await relay(
        this.config.relayerUrl,
        {
          proof,
          root: p.root,
          nullifiers: p.nullifiers,
          commitments: p.commitments,
          token,
          publicOut: 0n,
          fee,
          recipient: ZERO,
          relayer,
          deadline,
          encryptedOutputs: [bytesToHex(cts[0]), bytesToHex(cts[1])],
        },
        this.config.pool,
      );
      txHash = res.txHash;
    } catch (e) {
      throw new UserFacingError(`the relayer refused; nothing was spent (${untrusted("relayer", e instanceof Error ? e.message : e)})`);
    }
    let r: TransactionReceipt;
    try {
      r = await this.receipt(txHash, relayer);
      if (!hasEvent(r, this.config.pool, "Transacted", p.nullifiers)) throw new UserFacingError("that transaction isn't this spend");
    } catch (e) {
      throw this.afterSubmit(e, txHash);
    }
    await from.sync(r.blockNumber).catch(() => undefined);
    return { tx: txHash, explorer: `${this.config.explorer}/tx/${txHash}`, proveMs: ms };
  }
}

/**
 * The output of THIS swap: the Pool's Swapped event whose nullifiers are the ones we proved. A
 * relayer that returns some other transaction's hash gets no credit for it.
 */
export function swappedOut(r: TransactionReceipt, pool: Hex, nullifiers: readonly bigint[]): bigint {
  for (const ev of poolEvents(r, pool)) {
    if (ev.eventName === "Swapped" && sameNullifiers(ev.args.swap.nullifiers, nullifiers)) return ev.args.swap.amountOut;
  }
  throw new UserFacingError("that transaction isn't this swap (no Swapped event with its nullifiers)");
}

function hasEvent(r: TransactionReceipt, pool: Hex, name: "Transacted", nullifiers: readonly bigint[]): boolean {
  return poolEvents(r, pool).some((ev) => ev.eventName === name && sameNullifiers(ev.args.nullifiers, nullifiers));
}

function poolEvents(r: TransactionReceipt, pool: Hex) {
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

/** A short, stable id for an order: its batch key's first 12 hex digits and its slot. */
export const orderId = (o: Pick<OwnedOrder, "batchKey" | "slot">): string => `${o.batchKey.toString(16).padStart(64, "0").slice(0, 12)}-${o.slot}`;

function batchEvents(r: TransactionReceipt, pool: Hex) {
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
