/**
 * The batch solver (docs/BATCH.md). Orders placed through this relayer arrive with their openings
 * sealed to the solver's X-Wing key; they are stored sealed. After a batch's window closes, the
 * solver opens what it holds, checks each against the Pool's open slots, plans the clearing
 * (`planBatch`: net the sides, price the residual on the AMM), proves circuits/batch and submits
 * `BatchPool.settle`. It earns the fees of fills and priced refunds.
 *
 * Logs name batches (public) and outcomes only: never an opening, a size or a side.
 */
import {
  BATCH_WINDOW_SECONDS,
  type BatchRelayTransaction,
  type Hex,
  type NoirInputs,
  type OrderOpening,
  type RelayResult,
  SETTLE_PERIOD_SECONDS,
  batchOrdersView,
  buildSettlement,
  hexToBytes,
  openSealedOrder,
  planBatch,
} from "@shorproof/sdk";
import type { OrderStore, StoredOrder } from "./store";

/** What the solver reads from and sends to the chain (viem in server.ts, mocks in tests). */
export interface SolverChain {
  /** Timestamp of the latest block. */
  now(): Promise<bigint>;
  batch(pool: Hex, batchKey: Hex): Promise<{ count: number; open: number; settled: boolean }>;
  orderAt(pool: Hex, batchKey: Hex, slot: number): Promise<bigint>;
  /** The pool's swap adapter's roundTripFeeBps(route). */
  roundTripFeeBps(pool: Hex, route: Hex): Promise<bigint>;
  /** Exact-input quote on `route`. */
  quote(route: Hex, tokenIn: Hex, amountIn: bigint): Promise<bigint>;
  /** Where the order of a placing transaction landed; "pending" if there is no receipt yet, null if it failed. */
  orderPlacedIn(pool: Hex, txHash: Hex): Promise<{ batchKey: Hex; slot: number; window: bigint } | "pending" | null>;
  settle(pool: Hex, tx: BatchRelayTransaction): Promise<RelayResult>;
}

export interface BatchProver {
  prove(inputs: NoirInputs): Promise<Hex>;
}

export interface SolverParams {
  chainId: bigint;
  /** This relayer's address: fees are bound to it. */
  relayer: Hex;
  kemSecretKey: Uint8Array;
  settleDelaySeconds: number;
  /** Proven AMM output below the quote, so a small move still settles (the Pool keeps excess). */
  bufferBps?: bigint;
  /** Settlement transactions must land within this many seconds. */
  deadlineSeconds?: number;
}

export type BatchOutcome =
  | "waiting"
  | "expired"
  | "settled-elsewhere"
  | "no-openings"
  | "nothing-to-fill"
  | "submitted"
  | "reverted"
  | "failed";

export interface TickReport {
  pool: Hex;
  batchKey: Hex;
  outcome: BatchOutcome;
  txHash?: Hex;
  detail?: string;
}

/** Stop trying this long before the settle period ends (a settlement must land in time). */
const SETTLE_MARGIN_SECONDS = 120n;

export class Solver {
  private running = false;

  constructor(
    private readonly p: SolverParams,
    private readonly store: OrderStore,
    private readonly chain: SolverChain,
    private readonly prover: BatchProver,
    private readonly log: (msg: string) => void = (m) => console.log(m),
  ) {}

  /** One pass over every stored batch. Never runs twice at once. */
  async tick(): Promise<TickReport[]> {
    if (this.running) return [];
    this.running = true;
    try {
      await this.resolvePending();
      const now = await this.chain.now();
      const groups = new Map<string, StoredOrder[]>();
      for (const o of this.store.all()) {
        if (!o.batchKey || o.slot === undefined || o.window === undefined) continue;
        const k = `${o.pool}:${o.batchKey}`;
        groups.set(k, [...(groups.get(k) ?? []), o]);
      }
      const reports: TickReport[] = [];
      for (const orders of groups.values()) {
        const r = await this.settleBatch(orders, now).catch(
          (e): TickReport => ({ pool: orders[0]!.pool, batchKey: orders[0]!.batchKey!, outcome: "failed", detail: e instanceof Error ? e.message.slice(0, 200) : "unknown" }),
        );
        if (r.outcome !== "waiting") this.log(`solver ${r.batchKey.slice(0, 10)}… ${r.outcome}${r.txHash ? ` ${r.txHash}` : ""}${r.detail ? ` (${r.detail})` : ""}`);
        reports.push(r);
      }
      return reports;
    } finally {
      this.running = false;
    }
  }

  /** Orders whose placing transaction had no receipt yet when /order answered. */
  private async resolvePending(): Promise<void> {
    for (const o of this.store.all()) {
      if (o.batchKey) continue;
      const placed = await this.chain.orderPlacedIn(o.pool, o.txHash);
      if (placed === "pending") continue;
      if (placed === null) this.store.dropTx(o.txHash);
      else this.store.update(o.txHash, { batchKey: placed.batchKey, slot: placed.slot, window: placed.window.toString() });
    }
  }

  private async settleBatch(orders: StoredOrder[], now: bigint): Promise<TickReport> {
    const { pool, batchKey, tokenA, tokenB, route } = orders[0]!;
    const key = batchKey!;
    const window = BigInt(orders[0]!.window!);
    const report = (outcome: BatchOutcome, extra: Partial<TickReport> = {}): TickReport => ({ pool, batchKey: key, outcome, ...extra });
    const closesAt = (window + 1n) * BATCH_WINDOW_SECONDS;
    if (now < closesAt + BigInt(this.p.settleDelaySeconds)) return report("waiting");
    if (now >= closesAt + SETTLE_PERIOD_SECONDS - SETTLE_MARGIN_SECONDS) {
      this.store.dropBatch(pool, key);
      return report("expired");
    }
    const b = await this.chain.batch(pool, key);
    if (b.settled) {
      this.store.dropBatch(pool, key);
      return report("settled-elsewhere");
    }

    // The Pool's view: open slots carry their commitment, closed ones 0.
    const onChain = await Promise.all(Array.from({ length: b.count }, (_, i) => this.chain.orderAt(pool, key, i)));
    const view = batchOrdersView(b.open, onChain);
    const openings: (OrderOpening | null)[] = Array(b.count).fill(null);
    for (const o of orders) {
      const slot = o.slot!;
      if (slot >= b.count || view[slot] !== BigInt(o.commitment)) continue; // cancelled, or not this order
      openings[slot] = openSealedOrder(this.p.kemSecretKey, hexToBytes(o.sealed), BigInt(o.commitment));
    }
    if (openings.every((o) => o === null)) {
      this.store.dropBatch(pool, key);
      return report("no-openings");
    }

    const roundTrip = await this.chain.roundTripFeeBps(pool, route);
    const A = BigInt(tokenA);
    const B = BigInt(tokenB);
    const plan = await planBatch(openings, (sellA, x) => this.chain.quote(route, sellA ? tokenA : tokenB, x), roundTrip, this.p.bufferBps ?? 5n);
    if (!plan) return report("nothing-to-fill"); // try again next pass: the price may move

    const deadline = now + BigInt(this.p.deadlineSeconds ?? 600);
    const settlement = buildSettlement({
      tokenA: A,
      tokenB: B,
      orders: view,
      openings,
      status: plan.status,
      filled: plan.filled,
      fees: plan.fees,
      ratios: plan,
      ext: { chainId: this.p.chainId, pool, relayer: this.p.relayer, deadline },
    });
    const proof = await this.prover.prove(settlement.inputs);
    const tx: BatchRelayTransaction = {
      proof,
      tokenA,
      tokenB,
      route,
      window,
      filled: plan.filled,
      fees: plan.fees,
      sellA: plan.sellA,
      delta: plan.delta,
      ammOut: plan.ammOut,
      outputs: settlement.public.outputs,
      relayer: this.p.relayer,
      deadline,
    };
    const res = await this.chain.settle(pool, tx);
    if (res.status === "reverted") return report("reverted", { txHash: res.txHash });
    this.store.dropBatch(pool, key);
    return report("submitted", { txHash: res.txHash });
  }
}
