import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { encodeAbiParameters, keccak256, type PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import {
  type LeafInput,
  MerkleTree,
  NoteScanner,
  type Note,
  type OrderLeafInfo,
  type SettleLeafInfo,
  assetField,
  buildOrder,
  bytesToHex,
  clearingRatios,
  deriveKeys,
  hexToBytes,
  kemKeyPairFromSeed,
  leafFromWire,
  noteCommitment,
  nullifier,
  orderOpeningOf,
  orderToWire,
  randomField,
  sealOpening,
  settleToWire,
  syncFromChain,
} from "../src";

const E18 = 10n ** 18n;
const S = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../contracts/test/fixtures/batch/scenario.json", import.meta.url)), "utf8"),
);
const A = assetField(S.tokenA);
const B = assetField(S.tokenB);
const ROUTE_ID = BigInt(keccak256(S.route));
// BatchPoolReal.t.sol places the orders at 20835 days + 1 hour.
const WINDOW = (20835n * 86_400n + 3_600n) / 600n;
const batchKeyOf = (window: bigint) =>
  BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "uint64" }],
        [S.tokenA, S.tokenB, `0x${ROUTE_ID.toString(16).padStart(64, "0")}`, window],
      ),
    ),
  );
const KEY = batchKeyOf(WINDOW);

/** The make-batch-fixture people (test keys), each with an X-Wing key for their shield. */
const people = [
  { name: "alice", sk: 0x1234n, asset: A, shield: 120n * E18, rho: 0xa1n },
  { name: "bob", sk: 0x5678n, asset: B, shield: 40n * E18, rho: 0xb1n },
  { name: "carol", sk: 0x9abcn, asset: B, shield: 20n * E18, rho: 0xc1n },
  { name: "dave", sk: 0xdef0n, asset: A, shield: 5n * E18, rho: 0xd1n },
].map((p, i) => {
  const keys = deriveKeys(p.sk);
  const kem = kemKeyPairFromSeed(new Uint8Array(32).fill(i + 1));
  const note: Note = { npk: keys.npk, asset: p.asset, value: p.shield, rho: p.rho, policyHash: 0n };
  return { ...p, keys, kem, note };
});

const hexBig = (x: string) => BigInt(x);

/** Every leaf of the BatchPoolReal scenario, in Pool order: 4 shields, 4 orders, the settlement, dave's cancel. */
function scenarioLeaves(): { shields: LeafInput[]; orders: LeafInput[]; settle: LeafInput[]; refund: LeafInput[] } {
  const shields = people.map((p) => {
    const cm = noteCommitment(p.note);
    return { cm, ct: sealOpening(p.kem.publicKey, p.note, cm) };
  });
  const orders = S.orders.map(
    (o: { nullifiers: string[]; changeCommitment: string; changeHint: string; commitment: string; hint: string; ticket: string }, slot: number) => ({
      cm: hexBig(o.changeCommitment),
      order: {
        batchKey: KEY,
        tokenA: A,
        tokenB: B,
        nullifiers: [hexBig(o.nullifiers[0]!), hexBig(o.nullifiers[1]!)],
        changeHint: hexBig(o.changeHint),
        orderCommitment: hexBig(o.commitment),
        orderHint: hexBig(o.hint),
        routeId: ROUTE_ID,
        window: WINDOW,
        slot,
        ticket: hexBig(o.ticket),
      } satisfies OrderLeafInfo,
    }),
  );
  const st = S.settle;
  const ratios = clearingRatios(
    {
      filled: [BigInt(st.filled[0]), BigInt(st.filled[1])],
      fees: [BigInt(st.fees[0]), BigInt(st.fees[1])],
      sellA: st.sellA,
      delta: BigInt(st.delta),
      ammOut: BigInt(st.ammOut),
    },
    60n, // RateAdapter's round trip in BatchPoolReal.t.sol
  );
  const outputs = (xs: string[], num: readonly [bigint, bigint], den: readonly [bigint, bigint]) =>
    xs.flatMap((x, slot) => (BigInt(x) === 0n ? [] : [{ cm: BigInt(x), settle: { batchKey: KEY, slot, num, den } satisfies SettleLeafInfo }]));
  return {
    shields,
    orders,
    settle: outputs(st.outputs, ratios.num, ratios.den),
    refund: outputs(S.refund.outputs, [0n, 0n], [0n, 0n]),
  };
}

function scan(i: number) {
  const p = people[i]!;
  const s = new NoteScanner({ npk: p.keys.npk, nk: p.keys.nk, kemSecretKey: p.kem.secretKey });
  const l = scenarioLeaves();
  s.ingest(0, l.shields);
  s.ingest(4, l.orders);
  return { s, l };
}

describe("NoteScanner: batch orders (BatchPoolReal scenario)", () => {
  it("follows each person's order from placement to fill, refund or cancel", () => {
    const results = people.map((_, i) => {
      const { s, l } = scan(i);
      expect(s.openOrders()).toHaveLength(1);
      s.ingest(8, l.settle);
      const afterSettle = s.orders()[0]!.state;
      s.ingest(8 + l.settle.length, l.refund);
      return { s, afterSettle };
    });
    const [alice, bob, carol, dave] = results.map((r) => r.s);
    expect(results.map((r) => r.afterSettle)).toEqual(["filled", "filled", "refunded", "open"]);
    expect(dave!.orders()[0]!.state).toBe("cancelled");

    const value = (sc: NoteScanner) => sc.owned().map((o) => [o.position, o.note.asset === A ? "A" : "B", o.note.value]);
    // alice: shield 120 A, change 19 A, fill 50 B (40 A went to the AMM for 20 B; bob's 30 B too).
    expect(value(alice!)).toEqual([
      [0, "A", 120n * E18],
      [4, "A", 19n * E18],
      [8, "B", 50n * E18 - 1n],
    ]);
    // bob: change 9 B, fill 60 A.
    expect(value(bob!)).toEqual([
      [1, "B", 40n * E18],
      [5, "B", 9n * E18],
      [9, "A", 60n * E18 + 1n], // 100 A - 39.999… A to the AMM
    ]);
    // carol: limit out of reach, 19 B back, her fee charged.
    expect(value(carol!)).toEqual([
      [2, "B", 20n * E18],
      [6, "B", 0n],
      [10, "B", 19n * E18],
    ]);
    // dave: skipped by the solver, then cancelled: 5 A back (fee 0).
    expect(value(dave!)).toEqual([
      [3, "A", 5n * E18],
      [7, "A", 0n],
      [11, "A", 5n * E18],
    ]);
  });

  it("recovers the full opening: hint, side from the spent note, fee from conservation", () => {
    const { s } = scan(0);
    const o = s.orders()[0]!;
    expect(o).toMatchObject({ batchKey: KEY, slot: 0, side: false, amountIn: 100n * E18, minOut: 40n * E18, fee: E18, changePosition: 4, state: "open" });
    expect(orderOpeningOf(o)).not.toBeNull();
    const bob = scan(1).s.orders()[0]!;
    expect(bob).toMatchObject({ slot: 1, side: true, amountIn: 30n * E18, minOut: 55n * E18, fee: E18 });
    // The Pool records the tickets of orders too: agents must skip them.
    expect([...s.usedTickets]).toEqual(S.orders.map((x: { ticket: string }) => BigInt(x.ticket)));
  });

  it("ignores everyone else's orders and outputs", () => {
    const { s, l } = scan(0);
    s.ingest(8, l.settle);
    expect(s.orders().map((o) => o.slot)).toEqual([0]);
    expect(s.owned().map((o) => o.position)).toEqual([0, 4, 8]);
  });

  it("keeps the tree in Pool order: outputs from firstLeafIndex, zeros skipped", () => {
    const { s, l } = scan(3);
    s.ingest(8, l.settle);
    s.ingest(11, l.refund);
    const t = new MerkleTree();
    for (const x of [...l.shields, ...l.orders, ...l.settle, ...l.refund]) t.insert(x.cm);
    expect(s.tree.size).toBe(12);
    expect(s.tree.root()).toBe(t.root());
    expect(() => s.ingest(11, [])).toThrow(/leaf gap/);
  });

  it("rejects a settlement output that matches no candidate, and order data the Pool can't emit", () => {
    const { s, l } = scan(0);
    const bad = { ...l.settle[0]!, cm: 12345n };
    s.ingest(8, [bad]);
    expect(s.orders()[0]!.state).toBe("open");
    const o = l.orders[0]!.order!;
    for (const order of [{ ...o, slot: 16 }, { ...o, tokenA: B, tokenB: A }, { ...o, orderCommitment: 0n }]) {
      expect(() => s.ingest(9, [{ cm: 1n, order }])).toThrow(/order data/);
    }
    expect(() => s.ingest(9, [{ cm: 1n, order: o, settle: l.settle[0]!.settle }])).toThrow(/more than one kind/);
    expect(s.tree.size).toBe(9); // nothing inserted by the rejects
  });

  it("round-trips the indexer wire format", () => {
    const l = scenarioLeaves();
    const o = l.orders[1]!;
    expect(leafFromWire({ cm: `0x${o.cm.toString(16)}`, ct: "0x", order: orderToWire(o.order!) })).toEqual(o);
    const st = l.settle[0]!;
    expect(leafFromWire({ cm: `0x${st.cm.toString(16)}`, ct: "0x", settle: settleToWire(st.settle!) })).toEqual(st);
  });
});

describe("NoteScanner: an order next to an input the wallet never saw", () => {
  it("still finds the change and a fill, but leaves the fee unknown", () => {
    const keys = deriveKeys(0x77n);
    const kem = kemKeyPairFromSeed(new Uint8Array(32).fill(9));
    const tree = new MerkleTree();
    const seen: Note = { npk: keys.npk, asset: A, value: 10n * E18, rho: randomField(), policyHash: 0n };
    const hidden: Note = { npk: keys.npk, asset: A, value: 3n * E18, rho: randomField(), policyHash: 0n };
    const cmSeen = noteCommitment(seen);
    const cmHidden = noteCommitment(hidden);
    tree.insert(cmSeen);
    tree.insert(cmHidden);
    const built = buildOrder({
      keys,
      tree,
      tokenA: A,
      tokenB: B,
      side: false,
      amountIn: 12n * E18,
      minOut: 5n * E18,
      fee: E18 / 2n,
      inputs: [
        { note: seen, position: 0 },
        { note: hidden, position: 1 },
      ],
      route: hexToBytes(S.route),
      epoch: S.epoch,
      ticketK: 7n,
      ext: { chainId: 31337n, pool: S.pool, deadline: 1n << 40n },
    });
    const s = new NoteScanner({ npk: keys.npk, nk: keys.nk, kemSecretKey: kem.secretKey });
    s.ingest(0, [{ cm: cmSeen, ct: sealOpening(kem.publicKey, seen, cmSeen) }, { cm: cmHidden }]);
    const p = built.public;
    s.ingest(2, [
      {
        cm: p.changeCommitment,
        order: {
          batchKey: KEY,
          tokenA: A,
          tokenB: B,
          nullifiers: p.nullifiers,
          changeHint: p.changeHint,
          orderCommitment: p.commitment,
          orderHint: p.hint,
          routeId: ROUTE_ID,
          window: WINDOW,
          slot: 5,
          ticket: p.ticket,
        },
      },
    ]);
    const o = s.orders()[0]!;
    expect(o.fee).toBeNull();
    expect(orderOpeningOf(o)).toBeNull();
    expect(s.owned().map((x) => x.note.value)).toEqual([10n * E18, 10n * E18 + 3n * E18 - 12n * E18 - E18 / 2n]);
    // A fill at 1 A = 0.5 B: 6 B.
    const num = [1n, 0n] as const;
    const den = [2n, 0n] as const;
    const fillCm = noteCommitment({ npk: keys.npk, asset: B, value: 6n * E18, rho: o.outRho, policyHash: 0n });
    s.ingest(3, [{ cm: fillCm, settle: { batchKey: KEY, slot: 5, num, den } }]);
    expect(o.state).toBe("filled");
    expect(o.output?.note.value).toBe(6n * E18);
  });
});

describe("syncFromChain: Pool v3 events", () => {
  type Log = { eventName: string; blockNumber: bigint; logIndex: number; args: Record<string, unknown> };
  const h32 = (x: bigint) => `0x${x.toString(16).padStart(64, "0")}`;
  const addr = (x: bigint) => `0x${x.toString(16).padStart(40, "0")}`;

  function logs(): { logs: Log[]; root: bigint } {
    const l = scenarioLeaves();
    const tree = new MerkleTree();
    const out: Log[] = [];
    l.shields.forEach((x, i) => {
      out.push({ eventName: "Shielded", blockNumber: 10n, logIndex: i, args: { leafIndex: BigInt(i), commitment: x.cm, encryptedNote: bytesToHex(x.ct!) } });
      tree.insert(x.cm);
    });
    l.orders.forEach((x, i) => {
      const o = x.order!;
      out.push({
        eventName: "OrderPlaced",
        blockNumber: 11n,
        logIndex: i,
        args: {
          batchKey: h32(o.batchKey),
          leafIndex: BigInt(4 + i),
          tokenA: addr(o.tokenA),
          tokenB: addr(o.tokenB),
          order: {
            nullifiers: o.nullifiers,
            changeCommitment: x.cm,
            changeHint: o.changeHint,
            orderCommitment: o.orderCommitment,
            orderHint: o.orderHint,
            routeId: h32(o.routeId),
            window: o.window,
            slot: BigInt(o.slot),
            ticket: o.ticket,
          },
        },
      });
      tree.insert(x.cm);
    });
    const settled = (block: bigint, first: number, outputs: string[], num: readonly bigint[], den: readonly bigint[]): Log => ({
      eventName: "BatchSettled",
      blockNumber: block,
      logIndex: 0,
      args: {
        batchKey: h32(KEY),
        firstLeafIndex: BigInt(first),
        settlement: { outputs: outputs.map(BigInt), filled: [0n, 0n], fees: [0n, 0n], num, den, sellA: true, delta: 0n, ammOut: 0n, relayer: addr(0n) },
      },
    });
    const ratios = l.settle[0]!.settle!;
    out.push(settled(12n, 8, S.settle.outputs, ratios.num, ratios.den));
    for (const x of l.settle) tree.insert(x.cm);
    // An unpriced settlement with no outputs at all (e.g. one that skipped everything).
    out.push(settled(13n, 11, Array(16).fill("0x0"), [0n, 0n], [0n, 0n]));
    out.push(settled(14n, 11, S.refund.outputs, [0n, 0n], [0n, 0n]));
    for (const x of l.refund) tree.insert(x.cm);
    return { logs: out, root: tree.root() };
  }

  const client = (all: Log[], root: bigint) =>
    ({
      getBlockNumber: async () => 20n,
      getContractEvents: async ({ eventName, fromBlock, toBlock }: { eventName: string; fromBlock: bigint; toBlock: bigint }) =>
        all.filter((l) => l.eventName === eventName && l.blockNumber >= fromBlock && l.blockNumber <= toBlock).reverse(),
      readContract: async () => root,
    }) as unknown as PublicClient;

  it("reads orders and settlements when `batch` is set, and marks priced batches", async () => {
    const { logs: all, root } = logs();
    const d = people[3]!;
    const s = new NoteScanner({ npk: d.keys.npk, nk: d.keys.nk, kemSecretKey: d.kem.secretKey });
    const spent = new Set<bigint>();
    await syncFromChain(client(all, root), S.pool, { deployBlock: 1n }, s, spent, { batch: true, chunk: 3n });
    expect(s.tree.root()).toBe(root);
    expect(s.orders().map((o) => o.state)).toEqual(["cancelled"]);
    expect([...s.pricedBatches]).toEqual([KEY]);
    const nf = nullifier(d.keys.nk, noteCommitment(d.note), 3);
    expect(spent.has(nf)).toBe(true);
    expect(s.unspent(spent).map((o) => o.note.value)).toEqual([5n * E18]);
  });

  it("without `batch`, a v3 pool's root doesn't match (so a wallet can't silently miss orders)", async () => {
    const { logs: all, root } = logs();
    const d = people[3]!;
    const s = new NoteScanner({ npk: d.keys.npk, nk: d.keys.nk, kemSecretKey: d.kem.secretKey });
    await expect(syncFromChain(client(all, root), S.pool, { deployBlock: 1n }, s, new Set())).rejects.toThrow();
  });
});
