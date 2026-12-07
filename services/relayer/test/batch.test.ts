import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  type BatchRelayTransaction,
  type Hex,
  MerkleTree,
  type Note,
  type OrderOpening,
  type OrderRelayTransaction,
  RelayError,
  assetField,
  buildOrder,
  buildSettlement,
  bytesToHex,
  deriveKeys,
  encodeBatchRelayTransaction,
  encodeOrderRelayRequest,
  hexToBytes,
  kemKeyPairFromSeed,
  noteCommitment,
  openSealedOrder,
  orderCommitment,
  parseBatchRelayTransaction,
  parseOrderRelayRequest,
  planBatch,
  randomField,
  sealOrderOpening,
  settlementPublicInputsArray,
} from "@shorproof/sdk";
import type { RelayerConfig } from "../src/config";
import { checkCancelPolicy, checkOrderPolicy, selectBatchPool } from "../src/policy";
import { BbBatchProver } from "../src/prover";
import { type BatchProver, type SolverChain, Solver } from "../src/solver";
import { MemoryOrderStore } from "../src/store";

const A = "0x0000000000000000000000000000000000007003" as Hex;
const B = "0x0000000000000000000000000000000000007004" as Hex;
const POOL = "0x0000000000000000000000000000000000005003" as Hex;
const RELAYER = "0x000000000000000000000000000000000000beef" as Hex;
const ROUTE = `0x${"00".repeat(160)}` as Hex;
const E18 = 10n ** 18n;
const now = 1_800_000_000;
const kem = kemKeyPairFromSeed(new Uint8Array(32).fill(7));

const cfg: RelayerConfig = {
  privateKey: "0x01",
  rpcUrl: "",
  chainId: 46630,
  pool: "0x88142abade2578a45ff5dbc20fdd46f530a0af8c",
  pools: ["0x88142abade2578a45ff5dbc20fdd46f530a0af8c", POOL],
  port: 0,
  minFees: { [A]: 10n },
  defaultMinFee: 0n,
  minDeadlineSeconds: 120,
  maxQueued: 8,
  minEthBalanceWei: 0n,
  allowedOrigin: "*",
  solver: { kemSeed: new Uint8Array(32).fill(7), pools: [POOL], quoter: POOL, dataDir: "", settleDelaySeconds: 20, tickSeconds: 15, batchCircuit: "" },
};

const status = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return e instanceof RelayError ? e.status : -1;
  }
  return 0;
};

const opening = (side: boolean, amountIn: bigint, minOut: bigint, fee: bigint): OrderOpening => ({ outPartial: randomField(), side, amountIn, minOut, fee });

const orderTx = (o: OrderOpening): OrderRelayTransaction => ({
  proof: "0x1234",
  root: 1n,
  nullifiers: [2n, 3n],
  changeCommitment: 4n,
  changeHint: 5n,
  orderCommitment: orderCommitment(o),
  orderHint: 6n,
  tokenA: A,
  tokenB: B,
  route: ROUTE,
  epoch: Math.floor(now / 86_400),
  ticket: 7n,
  deadline: BigInt(now + 3600),
});

describe("/order and /cancel wire format", () => {
  const o = opening(false, 100n, 40n, 10n);
  const sealed = bytesToHex(sealOrderOpening(kem.publicKey, o));

  it("round-trips an order with its sealed opening", () => {
    const body = JSON.parse(JSON.stringify(encodeOrderRelayRequest(orderTx(o), sealed)));
    expect(parseOrderRelayRequest(body)).toEqual({ tx: orderTx(o), sealedOpening: sealed });
  });

  it("refuses any plaintext opening field, and oversized sealed data", () => {
    const enc = encodeOrderRelayRequest(orderTx(o), sealed);
    for (const k of ["opening", "side", "amountIn", "minOut", "fee", "outPartial"]) {
      expect(status(() => parseOrderRelayRequest({ ...enc, [k]: "1" }))).toBe(400);
    }
    expect(status(() => parseOrderRelayRequest({ ...enc, sealedOpening: `0x${"00".repeat(2049)}` }))).toBe(413);
    expect(status(() => parseOrderRelayRequest([enc]))).toBe(400);
  });

  it("round-trips a cancel and checks its shape", () => {
    const tx: BatchRelayTransaction = {
      proof: "0x12",
      tokenA: A,
      tokenB: B,
      route: ROUTE,
      window: 5n,
      filled: [0n, 0n],
      fees: [0n, 0n],
      sellA: false,
      delta: 0n,
      ammOut: 0n,
      outputs: Array.from({ length: 16 }, (_, i) => (i === 3 ? 99n : 0n)),
      relayer: "0x0000000000000000000000000000000000000000",
      deadline: BigInt(now + 3600),
    };
    const enc = JSON.parse(JSON.stringify(encodeBatchRelayTransaction(tx)));
    expect(parseBatchRelayTransaction(enc)).toEqual(tx);
    expect(status(() => parseBatchRelayTransaction({ ...enc, outputs: enc.outputs.slice(1) }))).toBe(400);
    expect(status(() => parseBatchRelayTransaction({ ...enc, sellA: "false" }))).toBe(400);
    expect(status(() => checkCancelPolicy(tx, cfg, now))).toBe(0);
    expect(status(() => checkCancelPolicy({ ...tx, filled: [1n, 0n] }, cfg, now))).toBe(422);
    expect(status(() => checkCancelPolicy({ ...tx, fees: [0n, 1n] }, cfg, now))).toBe(422);
    expect(status(() => checkCancelPolicy({ ...tx, outputs: Array(16).fill(0n) }, cfg, now))).toBe(422);
    expect(status(() => checkCancelPolicy({ ...tx, deadline: BigInt(now + 10) }, cfg, now))).toBe(422);
  });
});

describe("sealed openings", () => {
  it("open only with the solver key and only for their commitment", () => {
    const o = opening(true, 5n * E18, 9n * E18, E18);
    const sealed = sealOrderOpening(kem.publicKey, o);
    expect(openSealedOrder(kem.secretKey, sealed, orderCommitment(o))).toEqual(o);
    expect(openSealedOrder(kem.secretKey, sealed, orderCommitment({ ...o, fee: 0n }))).toBeNull();
    expect(openSealedOrder(kemKeyPairFromSeed(new Uint8Array(32).fill(8)).secretKey, sealed, orderCommitment(o))).toBeNull();
    const tampered = sealed.slice();
    tampered[tampered.length - 1]! ^= 1;
    expect(openSealedOrder(kem.secretKey, tampered, orderCommitment(o))).toBeNull();
  });
});

describe("order policy", () => {
  it("charges the minimum fee in the order's input token, and checks epoch, deadline and pair", () => {
    const sellA = opening(false, 100n, 40n, 10n);
    expect(status(() => checkOrderPolicy(orderTx(sellA), sellA, cfg, now))).toBe(0);
    const cheap = { ...sellA, fee: 9n };
    expect(status(() => checkOrderPolicy(orderTx(cheap), cheap, cfg, now))).toBe(422);
    const sellB = opening(true, 100n, 40n, 0n); // B has no minimum
    expect(status(() => checkOrderPolicy(orderTx(sellB), sellB, cfg, now))).toBe(0);
    expect(status(() => checkOrderPolicy({ ...orderTx(sellA), epoch: 1 }, sellA, cfg, now))).toBe(422);
    expect(status(() => checkOrderPolicy({ ...orderTx(sellA), deadline: BigInt(now + 60) }, sellA, cfg, now))).toBe(422);
    expect(status(() => checkOrderPolicy({ ...orderTx(sellA), tokenA: B, tokenB: A }, sellA, cfg, now))).toBe(422);
  });

  it("serves only its batch pools, and only with a solver", () => {
    expect(selectBatchPool(undefined, cfg)).toBe(POOL);
    expect(status(() => selectBatchPool(cfg.pool, cfg))).toBe(422);
    expect(status(() => selectBatchPool(POOL, { ...cfg, solver: undefined }))).toBe(503);
  });
});

// ------------------------------------------------------------------ the solver

const WINDOW = 3_000_000n;
const CLOSES = (WINDOW + 1n) * 600n;
const KEY = `0x${"ab".repeat(32)}` as Hex;

/** A chain with one batch: 1 A = 0.5 B on the AMM, round trip 60 bps. */
function mockChain(commitments: bigint[]) {
  const state = { now: CLOSES + 30n, open: (1 << commitments.length) - 1, settled: false };
  const sent: BatchRelayTransaction[] = [];
  const chain: SolverChain = {
    now: async () => state.now,
    batch: async () => ({ count: commitments.length, open: state.open, settled: state.settled }),
    orderAt: async (_p, _k, slot) => commitments[slot] ?? 0n,
    roundTripFeeBps: async () => 60n,
    quote: async (_r, tokenIn, x) => (tokenIn === A ? x / 2n : x * 2n),
    orderPlacedIn: async () => ({ batchKey: KEY, slot: 0, window: WINDOW }),
    settle: async (_pool, tx) => {
      sent.push(tx);
      return { txHash: "0xfeed", status: "success" };
    },
  };
  return { chain, state, sent };
}

const proofs: unknown[] = [];
const fakeProver: BatchProver = {
  prove: async (inputs) => {
    proofs.push(inputs);
    return "0x5eed";
  },
};

function solverWith(openings: OrderOpening[], sealTo = kem.publicKey) {
  const store = new MemoryOrderStore();
  openings.forEach((o, slot) =>
    store.add({
      pool: POOL,
      batchKey: KEY,
      slot,
      window: WINDOW.toString(),
      tokenA: A,
      tokenB: B,
      route: ROUTE,
      commitment: `0x${orderCommitment(o).toString(16)}`,
      sealed: bytesToHex(sealOrderOpening(sealTo, o)),
      txHash: `0x${slot.toString(16).padStart(64, "0")}`,
    }),
  );
  const m = mockChain(openings.map(orderCommitment));
  const solver = new Solver({ chainId: 46630n, relayer: RELAYER, kemSecretKey: kem.secretKey, settleDelaySeconds: 20, bufferBps: 0n }, store, m.chain, fakeProver, () => undefined);
  return { store, solver, ...m };
}

// alice sells 100 A (min 40 B), bob 30 B (min 55 A), carol 19 B (min 60 A: out of reach).
const scenario = () => [opening(false, 100n * E18, 40n * E18, E18), opening(true, 30n * E18, 55n * E18, E18), opening(true, 19n * E18, 60n * E18, E18)];

describe("Solver", () => {
  it("waits for the window to close, then settles what it can open", async () => {
    const orders = scenario();
    const s = solverWith(orders);
    s.state.now = CLOSES + 5n; // closed, but inside the settle delay
    expect((await s.solver.tick()).map((r) => r.outcome)).toEqual(["waiting"]);
    s.state.now = CLOSES + 30n;
    const [r] = await s.solver.tick();
    expect(r).toMatchObject({ outcome: "submitted", txHash: "0xfeed" });
    expect(s.store.all()).toEqual([]);

    const tx = s.sent[0]!;
    const plan = (await planBatch(orders, (sellA, x) => (sellA ? x / 2n : x * 2n), 60n, 0n))!;
    expect(plan.status).toEqual([1, 1, 2]);
    const expected = buildSettlement({
      tokenA: BigInt(A),
      tokenB: BigInt(B),
      orders: orders.map(orderCommitment),
      openings: orders,
      status: plan.status,
      filled: plan.filled,
      fees: plan.fees,
      ratios: plan,
      ext: { chainId: 46630n, pool: POOL, relayer: RELAYER, deadline: tx.deadline },
    });
    expect(tx).toMatchObject({ proof: "0x5eed", tokenA: A, tokenB: B, route: ROUTE, window: WINDOW, relayer: RELAYER, sellA: plan.sellA, delta: plan.delta, ammOut: plan.ammOut });
    expect(tx.filled).toEqual([100n * E18, 30n * E18]);
    expect(tx.fees).toEqual([E18, 2n * E18]);
    expect(tx.outputs).toEqual(expected.public.outputs);
    expect(tx.deadline).toBe(s.state.now + 600n);
  });

  it("skips a slot the owner cancelled, and drops batches that are settled, expired or unreadable", async () => {
    const orders = scenario();
    const s = solverWith(orders);
    s.state.open = 0b110; // alice cancelled
    await s.solver.tick();
    // Without alice, bob's 30 B go to the AMM at 2 A per B: 60 A ≥ 55; carol still out of reach.
    expect(s.sent[0]!.filled).toEqual([0n, 30n * E18]);
    expect(s.sent[0]!.outputs[0]).toBe(0n);

    const settled = solverWith(scenario());
    settled.state.settled = true;
    expect((await settled.solver.tick())[0]!.outcome).toBe("settled-elsewhere");
    expect(settled.store.all()).toEqual([]);

    const late = solverWith(scenario());
    late.state.now = CLOSES + 3600n - 100n;
    expect((await late.solver.tick())[0]!.outcome).toBe("expired");
    expect(late.sent).toEqual([]);

    const foreign = solverWith(scenario(), kemKeyPairFromSeed(new Uint8Array(32).fill(9)).publicKey);
    expect((await foreign.solver.tick())[0]!.outcome).toBe("no-openings");
  });

  it("keeps a batch it can't fill yet, and resolves orders whose receipt came late", async () => {
    const hopeless = solverWith([opening(false, 10n * E18, 50n * E18, 0n)]); // wants 5 B per A
    expect((await hopeless.solver.tick())[0]!.outcome).toBe("nothing-to-fill");
    expect(hopeless.store.all()).toHaveLength(1);

    const pending = solverWith([]);
    const o = scenario()[0]!;
    pending.store.add({ pool: POOL, tokenA: A, tokenB: B, route: ROUTE, commitment: `0x${orderCommitment(o).toString(16)}`, sealed: bytesToHex(sealOrderOpening(kem.publicKey, o)), txHash: "0x01" });
    pending.state.open = 1;
    pending.chain.orderAt = async () => orderCommitment(o);
    pending.chain.batch = async () => ({ count: 1, open: 1, settled: false });
    await pending.solver.tick();
    expect(pending.sent[0]!.filled).toEqual([100n * E18, 0n]);
  });
});

// ------------------------------------------------------------------ a real proof

describe("BbBatchProver", () => {
  const prover = new BbBatchProver(fileURLToPath(new URL("../circuits/batch.json", import.meta.url)), 4);
  afterAll(() => prover.close());

  it("proves the BatchPoolReal settlement with the pinned circuit, matching the fixture's public inputs", async () => {
    const S = JSON.parse(readFileSync(fileURLToPath(new URL("../../../contracts/test/fixtures/batch/scenario.json", import.meta.url)), "utf8"));
    // The make-batch-fixture people and orders (test keys).
    const tA = assetField(S.tokenA);
    const tB = assetField(S.tokenB);
    const people = [
      { sk: 0x1234n, asset: tA, shield: 120n * E18, rho: 0xa1n, side: false, amountIn: 100n * E18, minOut: 40n * E18, fee: E18, k: 0xa11cen },
      { sk: 0x5678n, asset: tB, shield: 40n * E18, rho: 0xb1n, side: true, amountIn: 30n * E18, minOut: 55n * E18, fee: E18, k: 0xb0bn },
      { sk: 0x9abcn, asset: tB, shield: 20n * E18, rho: 0xc1n, side: true, amountIn: 19n * E18, minOut: 60n * E18, fee: E18, k: 0xca401n },
      { sk: 0xdef0n, asset: tA, shield: 5n * E18, rho: 0xd1n, side: false, amountIn: 5n * E18, minOut: 1n, fee: 0n, k: 0xda7en },
    ];
    const tree = new MerkleTree();
    const notes: Note[] = people.map((p) => {
      const note: Note = { npk: deriveKeys(p.sk).npk, asset: p.asset, value: p.shield, rho: p.rho, policyHash: 0n };
      tree.insert(noteCommitment(note));
      return note;
    });
    const built = people.map((p, i) =>
      buildOrder({
        keys: deriveKeys(p.sk),
        tree,
        tokenA: tA,
        tokenB: tB,
        side: p.side,
        amountIn: p.amountIn,
        minOut: p.minOut,
        fee: p.fee,
        inputs: [
          { note: notes[i]!, position: i },
          { note: { ...notes[i]!, value: 0n, rho: p.rho + 1n }, position: 100 + i },
        ],
        route: hexToBytes(S.route),
        epoch: S.epoch,
        ticketK: p.k,
        ext: { chainId: 31337n, pool: S.pool, deadline: (1n << 64n) - 1n },
      }),
    );
    const openings = built.map((b, i) => (i === 3 ? null : b.opening));
    const plan = (await planBatch(openings, (sellA, x) => (sellA ? x / 2n : x * 2n), 60n, 0n))!;
    const settlement = buildSettlement({
      tokenA: tA,
      tokenB: tB,
      orders: built.map((b) => b.public.commitment),
      openings,
      status: plan.status,
      filled: plan.filled,
      fees: plan.fees,
      ratios: plan,
      ext: { chainId: 31337n, pool: S.pool, relayer: S.relayer, deadline: BigInt(S.deadline) },
    });
    const pi = settlementPublicInputsArray(settlement.public);
    expect(pi.map((x) => `0x${x.toString(16).padStart(64, "0")}`)).toEqual(S.settle.publicInputs);
    const proof = await prover.prove(settlement.inputs);
    expect(await prover.verify(proof, pi)).toBe(true);
    expect(await prover.verify(proof, pi.map((x, i) => (i === 2 ? x + 1n : x)))).toBe(false);
  }, 180_000);
});
