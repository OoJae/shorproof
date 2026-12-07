import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BATCH_SLOTS,
  MerkleTree,
  NO_PRICE,
  PRICE_TOLERANCE_BPS,
  Status,
  buildOrder,
  buildSettlement,
  clearResidual,
  clearingRatios,
  completeCommitment,
  deriveKeys,
  fillAmount,
  noteCommitment,
  openOrderHint,
  orderCommitment,
  orderHint,
  partialCommitment,
  planBatch,
  settlementOutput,
  swapRho,
  type Note,
  type OrderOpening,
  type Quote,
} from "../src";

const V = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../vectors/shorproof-v1.json", import.meta.url)), "utf8"),
).order;
const E18 = 10n ** 18n;
const A = 0x71178bac73cbeb415514eb542a8995b82669778dn; // token_a < token_b
const B = 0xc9f9c86933092bbbfff3ccb4b105a4a94bf3bd4en;

/** A fixed-rate AMM: 1 A = rate B (in bps). */
const fixedRate =
  (bps: bigint): Quote =>
  (sellA, x) =>
    sellA ? (x * bps) / 10_000n : (x * 10_000n) / bps;

/** A constant-product AMM with a 0.3% fee. */
const cpamm =
  (ra: bigint, rb: bigint): Quote =>
  (sellA, x) => {
    const [rin, rout] = sellA ? [ra, rb] : [rb, ra];
    const xin = (x * 997n) / 1000n;
    return (rout * xin) / (rin + xin);
  };

const order = (i: number, side: boolean, amountIn: bigint, minOut: bigint, fee = 0n): OrderOpening => ({
  outPartial: 0x1000n + BigInt(i),
  side,
  amountIn,
  minOut,
  fee,
});

describe("order derivations", () => {
  it("match vectors/shorproof-v1.json (Python, Noir, Solidity)", () => {
    const keys = deriveKeys(BigInt(V.sk));
    const nf0 = BigInt(V.nf0);
    expect(keys.nk).toBe(BigInt(V.nk));
    expect(swapRho(keys.nk, nf0, 1)).toBe(BigInt(V.rho));
    const outPartial = partialCommitment(keys.npk, BigInt(V.rho), 0n);
    expect(outPartial).toBe(BigInt(V.out_partial));
    const o = { outPartial, side: V.side === 1, amountIn: BigInt(V.amount_in), minOut: BigInt(V.min_out), fee: BigInt(V.fee) };
    expect(orderCommitment(o)).toBe(BigInt(V.order));
    expect(orderHint(keys.nk, nf0, o.amountIn, o.minOut)).toBe(BigInt(V.hint));
    expect(openOrderHint(keys.nk, nf0, BigInt(V.hint))).toEqual({ amountIn: o.amountIn, minOut: o.minOut });
    expect(openOrderHint(deriveKeys(0x9999n).nk, nf0, BigInt(V.hint))).toBeNull();
  });

  it("buildOrder matches circuits/order's owner fixture", () => {
    // `nargo test --package order print_owner_fixture --show-output`: sell 40 TSLA (token_b) for
    // at least 38 AMD, fee 1, one 100-TSLA note at leaf 0.
    const keys = deriveKeys(0x1234n);
    const note: Note = { npk: keys.npk, asset: B, value: 100n, rho: 0xaan, policyHash: 0n };
    const tree = new MerkleTree();
    tree.insert(noteCommitment(note));
    const { public: p, opening, changeValue } = buildOrder({
      keys,
      tree,
      tokenA: A,
      tokenB: B,
      side: true,
      amountIn: 40n,
      minOut: 38n,
      fee: 1n,
      inputs: [
        { note, position: 0 },
        { note: { ...note, value: 0n, rho: 0xbbn }, position: 1 },
      ],
      route: new Uint8Array([1]),
      epoch: 20429,
      ticketK: 0xdeadbeefcafen,
      ext: { chainId: 31337n, pool: "0x0000000000000000000000000000000000005002", deadline: 99n },
    });
    expect(p.root).toBe(0x21dbf15df6942e58cd4a9629b798321d87b8dbfb7a076c8f38fe4d3ddadac68dn);
    expect(p.nullifiers).toEqual([
      0x15815a6e92f3106d9375caf6965b04982f4e521783b7641862ca82d3c1aa5533n,
      0x1c918eb69e96ee843a7a7929ba9a2c1bf19ee6ae92ebc6c852a8fa01f77579f2n,
    ]);
    expect(p.changeCommitment).toBe(0x2df83d0c347c974a3b0b5666727978d84c6b2cb7e01f716408b73cb87b1142ean);
    expect(p.changeHint).toBe(0x2755d4e9e3b7d73d94e34f7f75b5624dabbe6aac6aebfdfa0130d43a8d0e9a3dn);
    expect(p.commitment).toBe(0x0a9a2d1e167c2c3edd23dcb22f59ae8026b31a0a5469d0206ea6057c157cc859n);
    expect(p.hint).toBe(0x2e3f06aa60d7f8fe774fe778cff8ba15cd67e84fdb965846a8cd8b59e33178dan);
    expect(p.ticket).toBe(0x2ec3ef87f173e3473d8b99498433701b5f509713251a6be122c673104360d13fn);
    expect(changeValue).toBe(59n);
    expect(orderCommitment(opening)).toBe(p.commitment);
  });

  it("refuses orders the circuit would reject", () => {
    const keys = deriveKeys(0x1234n);
    const note: Note = { npk: keys.npk, asset: A, value: 100n, rho: 1n, policyHash: 0n };
    const tree = new MerkleTree();
    tree.insert(noteCommitment(note));
    const base = {
      keys,
      tree,
      tokenA: A,
      tokenB: B,
      side: false,
      amountIn: 10n,
      minOut: 5n,
      fee: 0n,
      inputs: [
        { note, position: 0 },
        { note: { ...note, value: 0n, rho: 2n }, position: 1 },
      ] as [{ note: Note; position: number }, { note: Note; position: number }],
      route: new Uint8Array([1]),
      epoch: 1,
      ticketK: 7n,
      ext: { chainId: 1n, pool: "0x0000000000000000000000000000000000000001" as const, deadline: 9n },
    };
    expect(() => buildOrder({ ...base, tokenA: B, tokenB: A })).toThrow(/below tokenB/);
    expect(() => buildOrder({ ...base, minOut: 0n })).toThrow(/positive/);
    expect(() => buildOrder({ ...base, amountIn: 1n << 112n })).toThrow(/2\^112/);
    expect(() => buildOrder({ ...base, side: true })).toThrow(/asset_in/);
  });
});

describe("clearing (mirrors BatchPool._clearing)", () => {
  it("docs/BATCH.md example: 150 A vs 30 B at 1 A = 0.5 B", () => {
    const r = clearingRatios({ filled: [150n * E18, 30n * E18], fees: [0n, 0n], sellA: true, delta: 90n * E18, ammOut: 45n * E18 }, 60n);
    expect(r.num).toEqual([75n * E18, 60n * E18]);
    expect(r.den).toEqual([150n * E18, 30n * E18]);
    expect(fillAmount(100n * E18, r.num[0], r.den[0])).toBe(50n * E18);
    expect(fillAmount(30n * E18, r.num[1], r.den[1])).toBe(60n * E18);
  });

  it("refuses what the Pool refuses", () => {
    const base = { filled: [150n * E18, 30n * E18] as [bigint, bigint], fees: [0n, 0n] as [bigint, bigint], sellA: true };
    expect(() => clearingRatios({ ...base, delta: 0n, ammOut: 0n }, 60n)).toThrow(/BadClearing/);
    expect(() => clearingRatios({ ...base, delta: 89n * E18, ammOut: 445n * E18 / 10n }, 60n)).toThrow(/PriceNotUniform/);
    expect(() => clearingRatios({ filled: [10n, 0n], fees: [0n, 0n], sellA: true, delta: 9n, ammOut: 4n }, 60n)).toThrow(/one-sided/);
    expect(() => clearingRatios({ ...base, sellA: false, delta: 30n * E18, ammOut: 60n * E18 }, 60n)).toThrow(/PriceNotUniform/);
    // Tilting towards the AMM side: within the round trip (0.33%) ok, beyond (3%) not.
    expect(() => clearingRatios({ ...base, delta: 902n * E18 / 10n, ammOut: 451n * E18 / 10n }, 60n)).not.toThrow();
    expect(() => clearingRatios({ ...base, delta: 902n * E18 / 10n, ammOut: 451n * E18 / 10n }, 0n)).toThrow(/PriceNotUniform/);
    expect(() => clearingRatios({ ...base, delta: 92n * E18, ammOut: 46n * E18 }, 60n)).toThrow(/PriceNotUniform/);
  });

  it("clearResidual lands within tolerance on a constant-product pool", async () => {
    const q = cpamm(1_000n * E18, 600n * E18);
    for (const filled of [
      [150n * E18, 30n * E18],
      [3n * E18, 90n * E18],
      [10n * E18, 6n * E18], // the batch's ratio (0.6) is inside the AMM's spread: a tiny residual
      [7n * E18, 0n],
      [0n, 7n * E18],
    ] as [bigint, bigint][]) {
      const c = await clearResidual(filled, q, 60n, 0n);
      const r = clearingRatios({ ...c, filled, fees: [0n, 0n] }, 60n);
      // The AMM side gets at least the AMM's average price on the residual (within tolerance),
      // and at most the round trip more.
      const hi = c.sellA ? 0 : 1;
      const priceH = (r.num[hi] * 10n ** 18n) / r.den[hi];
      const amm = (c.ammOut * 10n ** 18n) / c.delta;
      expect(priceH * 10_000n >= amm * (10_000n - PRICE_TOLERANCE_BPS)).toBe(true);
    }
  });
});

describe("planBatch + settlement outputs", () => {
  it("fills what meets its limit, refunds what can't, skips what it can't open", async () => {
    const orders = [
      order(0, false, 100n * E18, 40n * E18, 1n * E18),
      order(1, false, 50n * E18, 20n * E18, 1n * E18),
      order(2, true, 30n * E18, 60n * E18, 1n * E18),
      order(3, true, 20n * E18, 60n * E18, 1n * E18), // wants 3 A per B
      null, // no opening
    ];
    const plan = (await planBatch(orders, fixedRate(5_000n), 60n, 0n))!;
    expect(plan.status).toEqual([Status.Fill, Status.Fill, Status.Fill, Status.Refund, Status.Skip]);
    expect(plan.filled).toEqual([150n * E18, 30n * E18]);
    expect(plan.fees).toEqual([2n * E18, 2n * E18]);
    expect(plan.sellA).toBe(true);
    expect(plan.delta).toBe(90n * E18);
    expect(plan.ammOut).toBe(45n * E18);

    const commitments = orders.map((o) => (o ? orderCommitment(o) : 777n)); // 777: an order we can't open
    const { public: pub } = buildSettlement({
      tokenA: A,
      tokenB: B,
      orders: commitments,
      openings: orders,
      status: plan.status,
      filled: plan.filled,
      fees: plan.fees,
      ratios: plan,
      ext: { chainId: 1n, pool: "0x0000000000000000000000000000000000000001", relayer: "0x0000000000000000000000000000000000000002", deadline: 5n },
    });
    expect(pub.outputs.length).toBe(BATCH_SLOTS);
    expect(pub.outputs[0]).toBe(completeCommitment(0x1000n, B, 50n * E18));
    expect(pub.outputs[2]).toBe(completeCommitment(0x1002n, A, 60n * E18));
    expect(pub.outputs[3]).toBe(completeCommitment(0x1003n, B, 20n * E18)); // fee kept
    expect(pub.outputs[4]).toBe(0n);
    expect(pub.orders[4]).toBe(777n);
  });

  it("a cancel returns amount + fee and needs no price", () => {
    const o = order(0, true, 30n, 1n, 2n);
    expect(settlementOutput(o, Status.Refund, NO_PRICE, A, B)).toBe(completeCommitment(o.outPartial, B, 32n));
    expect(() => settlementOutput(o, Status.Fill, NO_PRICE, A, B)).toThrow();
  });

  it("refuses openings that don't match the slot", () => {
    const o = order(0, false, 10n, 1n);
    expect(() =>
      buildSettlement({
        tokenA: A,
        tokenB: B,
        orders: [0n], // closed slot
        openings: [o],
        status: [Status.Refund],
        filled: [0n, 0n],
        fees: [0n, 0n],
        ratios: NO_PRICE,
        ext: { chainId: 1n, pool: "0x0000000000000000000000000000000000000001", relayer: "0x0000000000000000000000000000000000000002", deadline: 5n },
      }),
    ).toThrow(/doesn't match/);
  });

  it("random batches: limits hold, refunds are honest, outputs never exceed what the Pool holds", async () => {
    let seed = 42n;
    const rnd = (n: bigint) => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 64n);
      return (seed >> 16n) % n;
    };
    const q = cpamm(1_000n * E18, 600n * E18);
    for (let trial = 0; trial < 40; trial++) {
      const n = 1 + Number(rnd(BigInt(BATCH_SLOTS)));
      const orders: OrderOpening[] = [];
      for (let i = 0; i < n; i++) {
        const side = rnd(2n) === 1n;
        const amountIn = (1n + rnd(50n)) * E18;
        // Limits around the pool price (0.6 B per A), from generous to out of reach.
        const price = side ? 16_667n : 6_000n; // per 10_000
        const slack = 7_000n + rnd(4_000n);
        orders.push(order(i, side, amountIn, (amountIn * price * slack) / 10n ** 8n || 1n, rnd(3n) * 10n ** 15n));
      }
      const plan = await planBatch(orders, q, 60n, 5n);
      if (!plan) continue;
      const out: [bigint, bigint] = [0n, 0n];
      orders.forEach((o, i) => {
        const k = o.side ? 1 : 0;
        const qty = fillAmount(o.amountIn, plan.num[k], plan.den[k]);
        if (plan.status[i] === Status.Fill) {
          expect(qty >= o.minOut).toBe(true);
          out[k] += qty;
        }
        if (plan.status[i] === Status.Refund) expect(qty < o.minOut).toBe(true);
        settlementOutput(o, plan.status[i]!, plan, A, B); // throws on any inconsistency
      });
      // A sellers receive B: at most filled[B] + ammOut (or filled[B] - delta); and vice versa.
      const recvA = plan.sellA ? plan.filled[1] + plan.ammOut : plan.filled[1] - plan.delta;
      const recvB = plan.sellA ? plan.filled[0] - plan.delta : plan.filled[0] + plan.ammOut;
      expect(out[0] <= recvA).toBe(true);
      expect(out[1] <= recvB).toBe(true);
    }
  });
});


describe("cancels and sealed openings (SDK side)", () => {
  it("buildCancel refunds one slot with its fee against the Pool's view of the batch", async () => {
    const { buildCancel, batchOrdersView, decodeOrderOpening, encodeOrderOpening } = await import("../src");
    const o: OrderOpening = { outPartial: 0x1234n, side: true, amountIn: 7n * E18, minOut: 3n, fee: 2n };
    const others = [11n, 22n, orderCommitment(o), 44n];
    const view = batchOrdersView(0b0101, others); // slots 0 and 2 open
    expect(view.slice(0, 5)).toEqual([11n, 0n, orderCommitment(o), 0n, 0n]);
    const c = buildCancel({ opening: o, slot: 2, orders: view, tokenA: A, tokenB: B, ext: { chainId: 1n, pool: "0x0000000000000000000000000000000000000001", relayer: "0x0000000000000000000000000000000000000000", deadline: 9n } });
    expect(c.public.outputs[2]).toBe(completeCommitment(o.outPartial, B, 7n * E18 + 2n));
    expect(c.public.outputs.filter((x) => x !== 0n)).toHaveLength(1);
    expect(c.public.filled).toEqual([0n, 0n]);
    expect(() => buildCancel({ opening: o, slot: 1, orders: view, tokenA: A, tokenB: B, ext: { chainId: 1n, pool: "0x0000000000000000000000000000000000000001", relayer: "0x0000000000000000000000000000000000000000", deadline: 9n } })).toThrow(/closed/);
    expect(decodeOrderOpening(encodeOrderOpening(o))).toEqual(o);
    const bad = encodeOrderOpening(o);
    bad[63] = 2; // side = 2
    expect(decodeOrderOpening(bad)).toBeNull();
  });
});
