/**
 * A fake chain for indexer tests. Logs are ABI-encoded exactly as the Pool emits them (topics +
 * data) and decoded by viem's own `parseEventLogs`, as `getLogs` does. `currentRoot` at a block
 * is the root of every leaf inserted up to that block. No network, no keys.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  type AbiEvent,
  type Log,
  type PublicClient,
  encodeAbiParameters,
  encodeEventTopics,
  getAbiItem,
  keccak256,
  parseEventLogs,
} from "viem";
import {
  MerkleTree,
  type Note,
  assetField,
  batchPoolAbi,
  bytesToHex,
  clearingRatios,
  deriveKeys,
  kemKeyPairFromSeed,
  noteCommitment,
  nullifier,
  poolAbi,
  sealOpening,
  swapChangeHint,
  swapOutputs,
} from "@shorproof/sdk";
import type { IndexerConfig } from "../src/config";

export const POOL_V2 = "0xa6b1874d36aa7c0eed8d70191f3686839336acea" as const;
export const POOL_V3 = "0x438b4467f8f833673e868401a3792b98a429739e" as const;

const ev = (name: "Shielded" | "Transacted" | "Swapped" | "OrderPlaced" | "BatchSettled"): AbiEvent =>
  getAbiItem({ abi: name === "OrderPlaced" || name === "BatchSettled" ? batchPoolAbi : poolAbi, name }) as AbiEvent;

export class FakeChain {
  readonly logs: Log[] = [];
  private inserts: { block: bigint; logIndex: number; cms: bigint[] }[] = [];
  head = 0n;
  /** Blocks whose logs this RPC leaves out (a lagging node serving a short range). */
  readonly hide = new Set<bigint>();
  /** Every getLogs range asked for. */
  readonly ranges: [bigint, bigint][] = [];

  constructor(readonly pool: `0x${string}`) {}

  emit(name: Parameters<typeof ev>[0], args: Record<string, unknown>, block: bigint, logIndex: number, cms: bigint[]): void {
    const item = ev(name);
    const indexed = Object.fromEntries(item.inputs.filter((i) => i.indexed).map((i) => [i.name!, args[i.name!]]));
    const plain = item.inputs.filter((i) => !i.indexed);
    const topics = encodeEventTopics({ abi: [item], eventName: name, args: indexed } as never) as [`0x${string}`, ...`0x${string}`[]];
    const data = encodeAbiParameters(plain, plain.map((i) => args[i.name!]));
    this.logs.push({
      address: this.pool,
      topics,
      data,
      blockNumber: block,
      logIndex,
      blockHash: keccak256(`0x${block.toString(16).padStart(64, "0")}`),
      transactionHash: keccak256(`0x${(block * 1000n + BigInt(logIndex)).toString(16).padStart(64, "0")}`),
      transactionIndex: 0,
      removed: false,
    });
    this.inserts.push({ block, logIndex, cms });
    if (block > this.head) this.head = block;
  }

  rootAt(block: bigint): bigint {
    const t = new MerkleTree();
    const upTo = this.inserts.filter((x) => x.block <= block).sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1));
    for (const x of upTo) for (const cm of x.cms) t.insert(cm);
    return t.root();
  }

  private knownRoots(): Set<bigint> {
    const s = new Set<bigint>();
    for (let b = 0n; b <= this.head; b++) s.add(this.rootAt(b));
    return s;
  }

  private visible(address: string, from: bigint, to: bigint): Log[] {
    return this.logs.filter(
      (l) => l.address.toLowerCase() === address.toLowerCase() && l.blockNumber! >= from && l.blockNumber! <= to && !this.hide.has(l.blockNumber!),
    );
  }

  client(): PublicClient {
    return {
      getBlockNumber: async () => this.head,
      getLogs: async ({ address, events, fromBlock, toBlock, strict }: { address: string; events: AbiEvent[]; fromBlock: bigint; toBlock: bigint; strict: boolean }) => {
        this.ranges.push([fromBlock, toBlock]);
        // Newest first: the indexer must order by (block, logIndex) itself.
        return parseEventLogs({ abi: events, logs: this.visible(address, fromBlock, toBlock), strict }).reverse();
      },
      // What packages/sdk syncFromChain uses, so tests can compare both paths on the same chain.
      getContractEvents: async ({ address, abi, eventName, fromBlock, toBlock, strict }: { address: string; abi: readonly unknown[]; eventName: string; fromBlock: bigint; toBlock: bigint; strict: boolean }) =>
        parseEventLogs({ abi: abi as AbiEvent[], eventName, logs: this.visible(address, fromBlock, toBlock), strict } as never),
      readContract: async ({ functionName, blockNumber, args }: { functionName: string; blockNumber?: bigint; args?: readonly unknown[] }) => {
        if (functionName === "currentRoot") return this.rootAt(blockNumber ?? this.head);
        if (functionName === "isKnownRoot") return this.knownRoots().has(args![0] as bigint);
        throw new Error(`fake chain: no ${functionName}`);
      },
    } as unknown as PublicClient;
  }
}

export function testConfig(pool: `0x${string}`, over: Partial<IndexerConfig> = {}): IndexerConfig {
  return {
    rpcUrl: "http://fake",
    chainId: 46630,
    pool,
    poolVersion: "v2",
    batch: false,
    deployBlock: 5n,
    port: 0,
    pollMs: 1000,
    logChunk: 4n,
    confirmations: 2n,
    dataDir: "/nonexistent",
    allowedOrigin: "https://app.shorproof.dev",
    ...over,
  };
}

const addr = (x: bigint) => `0x${x.toString(16).padStart(40, "0")}` as const;
const b32 = (x: bigint) => `0x${x.toString(16).padStart(64, "0")}` as const;

export interface Person {
  name: string;
  keys: ReturnType<typeof deriveKeys>;
  kem: ReturnType<typeof kemKeyPairFromSeed>;
}

const person = (name: string, sk: bigint, seed: number): Person => ({ name, keys: deriveKeys(sk), kem: kemKeyPairFromSeed(new Uint8Array(32).fill(seed)) });

// ------------------------------------------------------------------ Pool v2: shields, a transfer, swaps

export const TSLA = assetField("0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E");
export const AMD = assetField("0x71178BAc73cBeb415514eB542a8995b82669778d");

/**
 * Block 10: other shields 5. Block 11: me 7. Block 12: other spends their note (outputs 2 to me,
 * 3 to other). Block 13: I swap my 7 (4 in, fee 1, 3 out), and other shields in the same block.
 * Block 14: other swaps.
 */
export function v2History(chain = new FakeChain(POOL_V2)) {
  const me = person("me", 11n, 1);
  const other = person("other", 22n, 2);
  let rho = 100n;
  const note = (p: Person, value: bigint, asset = TSLA): Note => ({ npk: p.keys.npk, asset, value, rho: rho++, policyHash: 0n });
  const ct = (p: Person, n: Note) => bytesToHex(sealOpening(p.kem.publicKey, n, noteCommitment(n)));
  const shield = (p: Person, n: Note, leaf: number, block: bigint, logIndex: number) =>
    chain.emit(
      "Shielded",
      { leafIndex: BigInt(leaf), commitment: noteCommitment(n), token: addr(n.asset), amount: n.value, partialNote: 1n, encryptedNote: ct(p, n) },
      block,
      logIndex,
      [noteCommitment(n)],
    );

  const n0 = note(other, 5n);
  shield(other, n0, 0, 10n, 0);
  const n1 = note(me, 7n);
  shield(me, n1, 1, 11n, 3);

  const [a, b] = [note(me, 2n), note(other, 3n)];
  const otherNf = nullifier(other.keys.nk, noteCommitment(n0), 0);
  chain.emit(
    "Transacted",
    { firstLeafIndex: 2n, nullifiers: [otherNf, 999n], commitments: [noteCommitment(a), noteCommitment(b)], encryptedOutputs: [ct(me, a), ct(other, b)] },
    12n,
    1,
    [noteCommitment(a), noteCommitment(b)],
  );

  const swap = (p: Person, inCm: bigint, inPos: number, pad: bigint, value: bigint, amountIn: bigint, fee: bigint, amountOut: bigint, ticket: bigint, first: number, block: bigint, logIndex: number) => {
    const nf0 = nullifier(p.keys.nk, inCm, inPos);
    const change = value - amountIn - fee;
    const o = swapOutputs(p.keys, nf0, 0n, TSLA, change, AMD, amountOut);
    const cms = [noteCommitment(o.change), noteCommitment(o.out)];
    chain.emit(
      "Swapped",
      {
        firstLeafIndex: BigInt(first),
        tokenIn: addr(TSLA),
        tokenOut: addr(AMD),
        swap: {
          nullifiers: [nf0, pad],
          changeCommitment: cms[0],
          changeHint: swapChangeHint(p.keys.nk, nf0, change),
          outCommitment: cms[1],
          amountIn,
          amountOut,
          relayer: addr(0xbeefn),
          fee,
          ticket,
          routeId: b32(0x77n),
        },
      },
      block,
      logIndex,
      cms,
    );
    return nf0;
  };
  const myNf = swap(me, noteCommitment(n1), 1, 4242n, 7n, 4n, 1n, 3n, 111n, 4, 13n, 0);
  shield(other, note(other, 9n), 6, 13n, 5);
  swap(other, noteCommitment(b), 3, 4343n, 3n, 1n, 0n, 1n, 222n, 7, 14n, 2);
  chain.head = 20n;
  return { chain, me, other, myNf, otherNf, leafCount: 9 };
}

// ------------------------------------------------------------------ Pool v3: the BatchPoolReal scenario

const E18 = 10n ** 18n;
const S = JSON.parse(readFileSync(fileURLToPath(new URL("../../../contracts/test/fixtures/batch/scenario.json", import.meta.url)), "utf8"));

/**
 * contracts/test/fixtures/batch/scenario.json, as Pool v3 logs: 4 shields (block 20), 4 orders
 * (block 21), the priced settlement (22), an unpriced settlement that skipped everything (23),
 * and dave's cancel (24). The same people and steps as packages/sdk/test/batchScan.test.ts.
 */
export function v3History(chain = new FakeChain(POOL_V3)) {
  const A = assetField(S.tokenA);
  const B = assetField(S.tokenB);
  const routeId = keccak256(S.route);
  const window = (20835n * 86_400n + 3_600n) / 600n;
  const batchKey = keccak256(
    encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "uint64" }], [S.tokenA, S.tokenB, routeId, window]),
  );
  const people = [
    { name: "alice", sk: 0x1234n, asset: A, shield: 120n * E18, rho: 0xa1n },
    { name: "bob", sk: 0x5678n, asset: B, shield: 40n * E18, rho: 0xb1n },
    { name: "carol", sk: 0x9abcn, asset: B, shield: 20n * E18, rho: 0xc1n },
    { name: "dave", sk: 0xdef0n, asset: A, shield: 5n * E18, rho: 0xd1n },
  ].map((p, i) => {
    const who = person(p.name, p.sk, i + 1);
    const note: Note = { npk: who.keys.npk, asset: p.asset, value: p.shield, rho: p.rho, policyHash: 0n };
    return { ...who, note };
  });

  people.forEach((p, i) => {
    const cm = noteCommitment(p.note);
    chain.emit(
      "Shielded",
      { leafIndex: BigInt(i), commitment: cm, token: addr(p.note.asset), amount: p.note.value, partialNote: 1n, encryptedNote: bytesToHex(sealOpening(p.kem.publicKey, p.note, cm)) },
      20n,
      i,
      [cm],
    );
  });

  S.orders.forEach((o: { nullifiers: string[]; changeCommitment: string; changeHint: string; commitment: string; hint: string; ticket: string }, slot: number) => {
    chain.emit(
      "OrderPlaced",
      {
        batchKey,
        leafIndex: BigInt(4 + slot),
        tokenA: S.tokenA,
        tokenB: S.tokenB,
        order: {
          nullifiers: [BigInt(o.nullifiers[0]!), BigInt(o.nullifiers[1]!)],
          changeCommitment: BigInt(o.changeCommitment),
          changeHint: BigInt(o.changeHint),
          orderCommitment: BigInt(o.commitment),
          orderHint: BigInt(o.hint),
          routeId,
          window,
          slot: BigInt(slot),
          ticket: BigInt(o.ticket),
        },
      },
      21n,
      slot,
      [BigInt(o.changeCommitment)],
    );
  });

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
  const settled = (outputs: string[], num: readonly bigint[], den: readonly bigint[], first: number, block: bigint) => {
    const outs = outputs.map((x) => BigInt(x));
    chain.emit(
      "BatchSettled",
      {
        batchKey,
        firstLeafIndex: BigInt(first),
        settlement: { outputs: outs, filled: [0n, 0n], fees: [0n, 0n], num, den, sellA: true, delta: 0n, ammOut: 0n, relayer: addr(0n) },
      },
      block,
      0,
      outs.filter((x) => x !== 0n),
    );
    return outs.filter((x) => x !== 0n).length;
  };
  const priced = settled(st.outputs, ratios.num, ratios.den, 8, 22n);
  settled(Array(16).fill("0x0"), [0n, 0n], [0n, 0n], 8 + priced, 23n);
  const refunds = settled(S.refund.outputs, [0n, 0n], [0n, 0n], 8 + priced, 24n);
  chain.head = 30n;
  return { chain, people, batchKey: BigInt(batchKey), leafCount: 8 + priced + refunds };
}

/** Bigints and byte arrays as strings, so scanner state compares with toEqual on plain JSON. */
export const plain = (x: unknown): unknown =>
  JSON.parse(JSON.stringify(x, (_, v) => (typeof v === "bigint" ? `${v}n` : v instanceof Uint8Array ? bytesToHex(v) : v)));
