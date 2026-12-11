/**
 * Wallet-side scanning. A client downloads every leaf and every spent nullifier from an
 * indexer (the same bytes every client gets), rebuilds the tree, trial-decrypts each
 * ciphertext and checks spends locally. It never asks anyone about a single note.
 *
 * The indexer is untrusted. It can withhold data (you'd miss a note, or try to spend one
 * that's already spent and see the proof revert), but it can't make you accept a wrong
 * tree: check the local root with `Pool.isKnownRoot` before proving.
 *
 * Swap leaves (Pool v2) carry no ciphertext. A wallet recognises its swap because one of the
 * spent nullifiers is its own, then rebuilds both notes: rho from nk and nullifiers[0], the
 * change value from the published hint, the output value from amountOut (docs/SWAP.md). Each
 * rebuilt note must reproduce its on-chain commitment, so bad swap data is ignored, not trusted.
 *
 * Batch orders (Pool v3, docs/BATCH.md) work the same way. An order's change leaf is opened like a
 * swap's; the order itself (amount and limit) from its hint, its side from the spent note's asset
 * and its fee from conservation. A settlement output at the order's slot is rebuilt as each
 * candidate (fill at the batch ratio, priced refund, unpriced refund) and kept if one matches.
 */
import { openNote, sealNote } from "./crypto/kem";
import { FIELD_MODULUS } from "./crypto/poseidon2";
import { bytesToHex, hexToBytes, type Hex } from "./joinsplit";
import { MAX_ORDER_AMOUNT, type OrderOpening, fillAmount, openOrderHint, orderCommitment } from "./batch";
import { MAX_VALUE, type Note, noteCommitment, nullifier, partialCommitment, swapRho } from "./notes";
import { recoverChangeValue, swapOutputs } from "./swap";
import { MerkleTree } from "./tree";

/** Sealed note opening: rho | value | asset | policy_hash, 32 bytes each. */
export const NOTE_OPENING_BYTES = 128;

export const fieldToBytes = (x: bigint): Uint8Array => hexToBytes(x.toString(16).padStart(64, "0"));
const bytesToField = (b: Uint8Array): bigint => BigInt(bytesToHex(b));

export function encodeOpening(n: Note): Uint8Array {
  const pt = new Uint8Array(NOTE_OPENING_BYTES);
  pt.set(fieldToBytes(n.rho), 0);
  pt.set(fieldToBytes(n.value), 32);
  pt.set(fieldToBytes(n.asset), 64);
  pt.set(fieldToBytes(n.policyHash), 96);
  return pt;
}

/** Seal a note's opening to its owner's X-Wing key, bound to its commitment. */
export const sealOpening = (recipientKemPublicKey: Uint8Array, n: Note, cm: bigint): Uint8Array =>
  sealNote(recipientKemPublicKey, encodeOpening(n), fieldToBytes(cm));

/**
 * Trial-decrypt one leaf. Returns the note only if it decrypts with our key AND its opening,
 * under our npk, recomputes the on-chain commitment.
 */
export function tryOpen(kemSecretKey: Uint8Array, npk: bigint, ciphertext: Uint8Array, cm: bigint): Note | null {
  const pt = openNote(kemSecretKey, ciphertext, fieldToBytes(cm));
  if (!pt || pt.length !== NOTE_OPENING_BYTES) return null;
  const n: Note = {
    npk,
    rho: bytesToField(pt.subarray(0, 32)),
    value: bytesToField(pt.subarray(32, 64)),
    asset: bytesToField(pt.subarray(64, 96)),
    policyHash: bytesToField(pt.subarray(96, 128)),
  };
  return noteCommitment(n) === cm ? n : null;
}

export interface OwnedNote {
  note: Note;
  position: number;
  cm: bigint;
  nullifier: bigint;
}

export interface ScanKeys {
  npk: bigint;
  nk: bigint;
  kemSecretKey: Uint8Array;
}

/** A Swapped event's public data, attached to both of its leaves. */
export interface SwapLeafInfo {
  nullifiers: readonly [bigint, bigint];
  changeHint: bigint;
  assetIn: bigint;
  assetOut: bigint;
  amountIn: bigint;
  amountOut: bigint;
  fee: bigint;
  ticket: bigint;
}

/** An OrderPlaced event's public data, attached to the order's change leaf. */
export interface OrderLeafInfo {
  batchKey: bigint;
  tokenA: bigint;
  tokenB: bigint;
  nullifiers: readonly [bigint, bigint];
  changeHint: bigint;
  orderCommitment: bigint;
  orderHint: bigint;
  routeId: bigint;
  window: bigint;
  slot: number;
  ticket: bigint;
}

/** A BatchSettled event's ratios, attached to each output leaf with the slot it settles. */
export interface SettleLeafInfo {
  batchKey: bigint;
  slot: number;
  num: readonly [bigint, bigint];
  den: readonly [bigint, bigint];
}

/** One leaf: a ciphertext (shield, transfer), swap data (swap outputs), an order's change, or a settlement output. */
export interface LeafInput {
  cm: bigint;
  ct?: Uint8Array;
  swap?: SwapLeafInfo;
  order?: OrderLeafInfo;
  settle?: SettleLeafInfo;
}

/**
 * open: escrowed, not settled. filled: settled at the batch price. refunded: the batch's price
 * missed the limit, amount returned, fee charged. cancelled: returned with its fee, by an
 * unpriced settlement (a cancel or a take-back).
 */
export type OrderState = "open" | "filled" | "refunded" | "cancelled";

/** One of our orders, rebuilt from chain data. */
export interface OwnedOrder {
  batchKey: bigint;
  slot: number;
  tokenA: bigint;
  tokenB: bigint;
  routeId: bigint;
  window: bigint;
  /** false: sells tokenA for tokenB. */
  side: boolean;
  amountIn: bigint;
  minOut: bigint;
  /**
   * From conservation over the inputs we know. Null when an input was a note this wallet never
   * saw: then fills and priced refunds are still found, but an unpriced refund (x + fee) is not.
   */
  fee: bigint | null;
  outPartial: bigint;
  /** rho of whatever the order settles into: P2(T_SWAP_RHO, nk, nf_0, 1) (BatchHatch needs it). */
  outRho: bigint;
  policyHash: bigint;
  nf0: bigint;
  commitment: bigint;
  /** Position of the change leaf. */
  changePosition: number;
  state: OrderState;
  /** The output note, once settled. */
  output?: OwnedNote;
}

/** The opening a settlement or cancel needs, if the fee is known. */
export const orderOpeningOf = (o: OwnedOrder): OrderOpening | null =>
  o.fee === null ? null : { outPartial: o.outPartial, side: o.side, amountIn: o.amountIn, minOut: o.minOut, fee: o.fee };

const orderKey = (batchKey: bigint, slot: number) => `${batchKey.toString(16)}:${slot}`;

/** Incremental scanner: feed it leaves in order; it keeps the tree and the notes that are ours. */
export class NoteScanner {
  readonly tree = new MerkleTree();
  /** Every epoch ticket any swap has used (public data): an agent picks an unused k from these. */
  readonly usedTickets = new Set<bigint>();
  private readonly mine: OwnedNote[] = [];
  private readonly byNullifier = new Map<bigint, OwnedNote>();
  private readonly myOrders = new Map<string, OwnedOrder>();
  /** Set between a swap's change leaf and its output leaf (a page may end in between). */
  private pendingSwap: string | null = null;

  constructor(private readonly keys: ScanKeys) {}

  /**
   * Append leaves starting at `from`, which must equal the current tree size. Data the Pool
   * could never have emitted throws BEFORE the leaf is inserted, so the scanner stays
   * consistent and the caller can retry from `tree.size` against another source.
   */
  ingest(from: number, leaves: readonly LeafInput[]): void {
    if (from !== this.tree.size) throw new Error(`leaf gap: have ${this.tree.size}, got page from ${from}`);
    for (const { cm, ct, swap, order, settle } of leaves) {
      if ([swap, order, settle].filter((x) => x !== undefined).length > 1) throw new Error(`leaf ${this.tree.size}: more than one kind`);
      const leg = this.swapLeg(swap);
      if (order) checkOrderInfo(order, this.tree.size);
      if (settle) checkSettleInfo(settle, this.tree.size);
      const position = this.tree.insert(cm);
      let note: Note | null = null;
      let settled: { note: Note; order: OwnedOrder; state: OrderState } | null = null;
      if (swap && leg !== null) {
        this.usedTickets.add(swap.ticket);
        this.pendingSwap = leg === 0 ? swapKey(swap) : null;
        note = this.openSwapLeaf(swap, cm, leg);
      } else if (order) {
        this.usedTickets.add(order.ticket);
        note = this.openOrderLeaf(order, cm, position);
      } else if (settle) {
        settled = this.openSettleLeaf(settle, cm);
        note = settled?.note ?? null;
      } else if (ct && ct.length > 0) {
        note = tryOpen(this.keys.kemSecretKey, this.keys.npk, ct, cm);
      }
      if (note) {
        const owned = { note, position, cm, nullifier: nullifier(this.keys.nk, cm, position) };
        this.mine.push(owned);
        this.byNullifier.set(owned.nullifier, owned);
        if (settled) {
          settled.order.state = settled.state;
          settled.order.output = owned;
        }
      }
    }
  }

  /**
   * An order's change leaf. Ours if one spent nullifier is ours and the change opens with our nk;
   * then the order is tracked from its hint, the spent note's asset (side) and conservation (fee).
   */
  private openOrderLeaf(o: OrderLeafInfo, cm: bigint, position: number): Note | null {
    const in0 = this.byNullifier.get(o.nullifiers[0]);
    const in1 = this.byNullifier.get(o.nullifiers[1]);
    const input = in0 ?? in1;
    if (!input) return null;
    const assetIn = input.note.asset;
    if (assetIn !== o.tokenA && assetIn !== o.tokenB) return null;
    const side = assetIn === o.tokenB;
    const nf0 = o.nullifiers[0];
    const changeValue = recoverChangeValue(this.keys.nk, nf0, o.changeHint);
    if (changeValue === null) return null;
    const policy = input.note.policyHash;
    const assetOut = side ? o.tokenA : o.tokenB;
    const { change } = swapOutputs(this.keys, nf0, policy, assetIn, changeValue, assetOut, 0n);
    if (noteCommitment(change) !== cm) return null;

    const terms = openOrderHint(this.keys.nk, nf0, o.orderHint);
    if (terms) {
      const outRho = swapRho(this.keys.nk, nf0, 1);
      const outPartial = partialCommitment(this.keys.npk, outRho, policy);
      // Unknown inputs count as zero (padding); the commitment decides whether that was right.
      const fee = (in0?.note.value ?? 0n) + (in1?.note.value ?? 0n) - changeValue - terms.amountIn;
      const opening: OrderOpening = { outPartial, side, amountIn: terms.amountIn, minOut: terms.minOut, fee };
      const feeKnown = fee >= 0n && fee < MAX_ORDER_AMOUNT && orderCommitment(opening) === o.orderCommitment;
      this.myOrders.set(orderKey(o.batchKey, o.slot), {
        batchKey: o.batchKey,
        slot: o.slot,
        tokenA: o.tokenA,
        tokenB: o.tokenB,
        routeId: o.routeId,
        window: o.window,
        side,
        amountIn: terms.amountIn,
        minOut: terms.minOut,
        fee: feeKnown ? fee : null,
        outPartial,
        outRho,
        policyHash: policy,
        nf0,
        commitment: o.orderCommitment,
        changePosition: position,
        state: "open",
      });
    }
    return change;
  }

  /** A settlement output at one of our orders' slots: whichever candidate reproduces `cm`. */
  private openSettleLeaf(s: SettleLeafInfo, cm: bigint): { note: Note; order: OwnedOrder; state: OrderState } | null {
    const o = this.myOrders.get(orderKey(s.batchKey, s.slot));
    if (!o || o.state !== "open") return null;
    const k = o.side ? 1 : 0;
    const [tokenIn, tokenOut] = o.side ? [o.tokenB, o.tokenA] : [o.tokenA, o.tokenB];
    const num = s.num[k]!;
    const den = s.den[k]!;
    const candidates: { asset: bigint; value: bigint; state: OrderState }[] = [];
    if (den !== 0n) {
      const q = fillAmount(o.amountIn, num, den);
      if (q >= o.minOut && q > 0n && q <= MAX_VALUE) candidates.push({ asset: tokenOut, value: q, state: "filled" });
      else candidates.push({ asset: tokenIn, value: o.amountIn, state: "refunded" });
    } else if (o.fee !== null) {
      candidates.push({ asset: tokenIn, value: o.amountIn + o.fee, state: "cancelled" });
    }
    for (const c of candidates) {
      const note: Note = { npk: this.keys.npk, asset: c.asset, value: c.value, rho: o.outRho, policyHash: o.policyHash };
      if (noteCommitment(note) === cm) return { note, order: o, state: c.state };
    }
    return null;
  }

  /** Batches whose one priced settlement has happened: open orders there can only be taken back. */
  readonly pricedBatches = new Set<bigint>();

  markPriced(batchKey: bigint): void {
    this.pricedBatches.add(batchKey);
  }

  /** Every order of ours seen so far, in placement order. */
  orders(): readonly OwnedOrder[] {
    return [...this.myOrders.values()];
  }

  /** Orders still in escrow. */
  openOrders(): OwnedOrder[] {
    return this.orders().filter((o) => o.state === "open");
  }

  /**
   * Which leaf of its swap this is: 0 = change (at firstLeafIndex), 1 = output. The Pool
   * inserts both in one call, so a swap leaf either completes the pending swap with the same
   * record or starts a new one. Throws on anything else, before any state changes.
   */
  private swapLeg(swap: SwapLeafInfo | undefined): 0 | 1 | null {
    const at = this.tree.size;
    if (!swap) {
      if (this.pendingSwap !== null) throw new Error(`leaf ${at}: expected the output leaf of the swap before it`);
      return null;
    }
    checkSwapInfo(swap, at);
    if (this.pendingSwap === null) return 0;
    if (swapKey(swap) !== this.pendingSwap) throw new Error(`leaf ${at}: swap record differs from its change leaf`);
    return 1;
  }

  /** The change (leg 0) or output (leg 1) note of a swap that spent one of our notes. */
  private openSwapLeaf(sw: SwapLeafInfo, cm: bigint, leg: 0 | 1): Note | null {
    const input = this.byNullifier.get(sw.nullifiers[0]) ?? this.byNullifier.get(sw.nullifiers[1]);
    if (!input) return null;
    const nf0 = sw.nullifiers[0];
    if (leg === 0) {
      // From the hint, not from our inputs: the other input may be a note we never saw.
      const changeValue = recoverChangeValue(this.keys.nk, nf0, sw.changeHint);
      if (changeValue === null) return null;
      const { change } = swapOutputs(this.keys, nf0, input.note.policyHash, sw.assetIn, changeValue, sw.assetOut, 0n);
      return noteCommitment(change) === cm ? change : null;
    }
    if (sw.amountOut > MAX_VALUE) return null;
    const { out } = swapOutputs(this.keys, nf0, input.note.policyHash, sw.assetIn, 0n, sw.assetOut, sw.amountOut);
    return noteCommitment(out) === cm ? out : null;
  }

  owned(): readonly OwnedNote[] {
    return this.mine;
  }

  /** Notes with value whose nullifier isn't in the spent set. */
  unspent(spent: ReadonlySet<bigint>): OwnedNote[] {
    return this.mine.filter((o) => o.note.value > 0n && !spent.has(o.nullifier));
  }
}

const ADDRESS_LIMIT = 1n << 160n;
const UINT256_LIMIT = 1n << 256n;

/** Throws unless `sw` is something Pool v2's Swapped event can carry (canonical fields, address-sized assets). */
function checkSwapInfo(sw: SwapLeafInfo, at: number): void {
  const field = (x: bigint) => x >= 0n && x < FIELD_MODULUS;
  const u256 = (x: bigint) => x >= 0n && x < UINT256_LIMIT;
  const ok =
    field(sw.nullifiers[0]) &&
    field(sw.nullifiers[1]) &&
    field(sw.changeHint) &&
    field(sw.ticket) &&
    sw.assetIn >= 0n &&
    sw.assetIn < ADDRESS_LIMIT &&
    sw.assetOut >= 0n &&
    sw.assetOut < ADDRESS_LIMIT &&
    u256(sw.amountIn) &&
    u256(sw.amountOut) &&
    u256(sw.fee);
  if (!ok) throw new Error(`leaf ${at}: swap data out of range (not from the Pool)`);
}

/** Throws unless `o` is something BatchPool's OrderPlaced event can carry. */
function checkOrderInfo(o: OrderLeafInfo, at: number): void {
  const field = (x: bigint) => x >= 0n && x < FIELD_MODULUS;
  const ok =
    field(o.nullifiers[0]) &&
    field(o.nullifiers[1]) &&
    field(o.changeHint) &&
    field(o.orderCommitment) &&
    o.orderCommitment !== 0n &&
    field(o.orderHint) &&
    field(o.ticket) &&
    o.batchKey >= 0n &&
    o.batchKey < UINT256_LIMIT &&
    o.routeId >= 0n &&
    o.routeId < UINT256_LIMIT &&
    o.tokenA >= 0n &&
    o.tokenA < o.tokenB &&
    o.tokenB < ADDRESS_LIMIT &&
    o.window >= 0n &&
    o.window < 1n << 64n &&
    Number.isInteger(o.slot) &&
    o.slot >= 0 &&
    o.slot < 16;
  if (!ok) throw new Error(`leaf ${at}: order data out of range (not from the Pool)`);
}

/** Throws unless `s` is something BatchPool's BatchSettled event can carry. */
function checkSettleInfo(s: SettleLeafInfo, at: number): void {
  const ratio = (x: bigint) => x >= 0n && x < UINT256_LIMIT;
  const ok =
    s.batchKey >= 0n &&
    s.batchKey < UINT256_LIMIT &&
    Number.isInteger(s.slot) &&
    s.slot >= 0 &&
    s.slot < 16 &&
    s.num.every(ratio) &&
    s.den.every(ratio);
  if (!ok) throw new Error(`leaf ${at}: settlement data out of range (not from the Pool)`);
}

const swapKey = (sw: SwapLeafInfo): string =>
  [sw.nullifiers[0], sw.nullifiers[1], sw.changeHint, sw.assetIn, sw.assetOut, sw.amountIn, sw.amountOut, sw.fee, sw.ticket].join(",");

/** Sum of unspent values per asset (asset field element as 0x-address, lowercase). */
export function balances(notes: readonly OwnedNote[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const { note } of notes) {
    const key = `0x${note.asset.toString(16).padStart(40, "0")}`;
    out.set(key, (out.get(key) ?? 0n) + note.value);
  }
  return out;
}

// ------------------------------------------------------------------ indexer wire format

export interface IndexerInfo {
  version: string;
  chainId: number;
  pool: Hex;
  deployBlock: string;
  syncedBlock: string;
  leafCount: number;
  nullifierCount: number;
  root: Hex;
  /** The pool version the indexer was configured for ("v0" … "v3"). */
  poolVersion?: string;
  /** True for Pool v3 (BatchPool): order and settlement leaves are served too. */
  batch?: boolean;
  /** True when the indexer hasn't reached the chain for a while (its data may be old). */
  stale?: boolean;
}

/** SwapLeafInfo on the wire (indexer JSON). */
export interface SwapLeafWire {
  nullifiers: [Hex, Hex];
  changeHint: Hex;
  assetIn: Hex;
  assetOut: Hex;
  amountIn: string;
  amountOut: string;
  fee: string;
  ticket: Hex;
}

/** OrderLeafInfo on the wire. */
export interface OrderLeafWire {
  batchKey: Hex;
  tokenA: Hex;
  tokenB: Hex;
  nullifiers: [Hex, Hex];
  changeHint: Hex;
  orderCommitment: Hex;
  orderHint: Hex;
  routeId: Hex;
  window: string;
  slot: number;
  ticket: Hex;
}

/** SettleLeafInfo on the wire. */
export interface SettleLeafWire {
  batchKey: Hex;
  slot: number;
  num: [string, string];
  den: [string, string];
}

export interface LeafWire {
  cm: Hex;
  ct: Hex;
  swap?: SwapLeafWire;
  order?: OrderLeafWire;
  settle?: SettleLeafWire;
}

export interface LeavesPage {
  from: number;
  /** `ct` is "0x" for swap, order and settlement leaves, which carry their event data instead. */
  leaves: LeafWire[];
  next: number | null;
}

export const swapToWire = (s: SwapLeafInfo): SwapLeafWire => {
  const h = (x: bigint) => `0x${x.toString(16)}` as Hex;
  return {
    nullifiers: [h(s.nullifiers[0]), h(s.nullifiers[1])],
    changeHint: h(s.changeHint),
    assetIn: h(s.assetIn),
    assetOut: h(s.assetOut),
    amountIn: s.amountIn.toString(),
    amountOut: s.amountOut.toString(),
    fee: s.fee.toString(),
    ticket: h(s.ticket),
  };
};

export const swapFromWire = (w: SwapLeafWire): SwapLeafInfo => ({
  nullifiers: [BigInt(w.nullifiers[0]), BigInt(w.nullifiers[1])],
  changeHint: BigInt(w.changeHint),
  assetIn: BigInt(w.assetIn),
  assetOut: BigInt(w.assetOut),
  amountIn: BigInt(w.amountIn),
  amountOut: BigInt(w.amountOut),
  fee: BigInt(w.fee),
  ticket: BigInt(w.ticket),
});

const hx = (x: bigint) => `0x${x.toString(16)}` as Hex;

export const orderToWire = (o: OrderLeafInfo): OrderLeafWire => ({
  batchKey: hx(o.batchKey),
  tokenA: hx(o.tokenA),
  tokenB: hx(o.tokenB),
  nullifiers: [hx(o.nullifiers[0]), hx(o.nullifiers[1])],
  changeHint: hx(o.changeHint),
  orderCommitment: hx(o.orderCommitment),
  orderHint: hx(o.orderHint),
  routeId: hx(o.routeId),
  window: o.window.toString(),
  slot: o.slot,
  ticket: hx(o.ticket),
});

export const orderFromWire = (w: OrderLeafWire): OrderLeafInfo => ({
  batchKey: BigInt(w.batchKey),
  tokenA: BigInt(w.tokenA),
  tokenB: BigInt(w.tokenB),
  nullifiers: [BigInt(w.nullifiers[0]), BigInt(w.nullifiers[1])],
  changeHint: BigInt(w.changeHint),
  orderCommitment: BigInt(w.orderCommitment),
  orderHint: BigInt(w.orderHint),
  routeId: BigInt(w.routeId),
  window: BigInt(w.window),
  slot: w.slot,
  ticket: BigInt(w.ticket),
});

export const settleToWire = (s: SettleLeafInfo): SettleLeafWire => ({
  batchKey: hx(s.batchKey),
  slot: s.slot,
  num: [s.num[0].toString(), s.num[1].toString()],
  den: [s.den[0].toString(), s.den[1].toString()],
});

export const settleFromWire = (w: SettleLeafWire): SettleLeafInfo => ({
  batchKey: BigInt(w.batchKey),
  slot: w.slot,
  num: [BigInt(w.num[0]), BigInt(w.num[1])],
  den: [BigInt(w.den[0]), BigInt(w.den[1])],
});

/** One wire leaf as the scanner takes it. */
export function leafFromWire(l: LeafWire): LeafInput {
  const cm = BigInt(l.cm);
  if (l.swap) return { cm, swap: swapFromWire(l.swap) };
  if (l.order) return { cm, order: orderFromWire(l.order) };
  if (l.settle) return { cm, settle: settleFromWire(l.settle) };
  return { cm, ct: hexToBytes(l.ct) };
}

export interface NullifiersPage {
  from: number;
  nullifiers: Hex[];
  next: number | null;
}

export const INDEXER_LIMITS = { leavesPerPage: 500, nullifiersPerPage: 5000 } as const;

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`indexer ${res.status}: ${await res.text().catch(() => "")}`);
  return (await res.json()) as T;
}

export const getIndexerInfo = (base: string) => getJson<IndexerInfo>(`${base.replace(/\/$/, "")}/info`);

export interface IndexerSyncOptions {
  /**
   * The Pool's own answer for a root (e.g. `Pool.isKnownRoot` over any RPC). The indexer's
   * `/info.root` is only the indexer's claim; pass this so a lying indexer is caught here and
   * not when a proof reverts.
   */
  isKnownRoot?: (root: bigint) => Promise<boolean>;
  /** Refuse an indexer that serves another chain or pool, before reading any page. */
  expect?: { chainId: number; pool: Hex };
  /**
   * The block the caller's state already reflects. An indexer that isn't past it has nothing
   * new, so `IndexerBehindError` is thrown before anything is read.
   */
  afterBlock?: bigint;
}

/** The indexer has less than the caller already has. Nothing was read or changed. */
export class IndexerBehindError extends Error {}

/**
 * Pull everything new from an indexer into `scanner` and `spent`. Reads only up to the
 * counts in one `/info` snapshot, so leaves and nullifiers describe the same moment.
 *
 * Throws on anything inconsistent. Pages may already be in `scanner` by then, so on an error
 * other than `IndexerBehindError` the caller should discard it and rebuild (or pass a scanner
 * it can throw away). Settlement leaves with a price mark their batch as priced, as
 * `syncFromChain` does.
 */
export async function syncFromIndexer(
  base: string,
  scanner: NoteScanner,
  spent: Set<bigint>,
  nullifiersFrom = 0,
  opts: IndexerSyncOptions = {},
): Promise<{ info: IndexerInfo; nullifiersSeen: number }> {
  const root = base.replace(/\/$/, "");
  const info = await getIndexerInfo(root);
  if (opts.expect && (info.chainId !== opts.expect.chainId || String(info.pool).toLowerCase() !== opts.expect.pool.toLowerCase())) {
    throw new Error(`the indexer serves pool ${info.pool} on chain ${info.chainId}, not ${opts.expect.pool} on ${opts.expect.chainId}`);
  }
  if (info.leafCount < scanner.tree.size || info.nullifierCount < nullifiersFrom) {
    throw new IndexerBehindError(`the indexer has ${info.leafCount} leaves and ${info.nullifierCount} nullifiers; we already have more`);
  }
  if (opts.afterBlock !== undefined && BigInt(info.syncedBlock) <= opts.afterBlock) {
    throw new IndexerBehindError(`the indexer is at block ${info.syncedBlock}; we already have block ${opts.afterBlock}`);
  }
  for (let from: number | null = scanner.tree.size; from != null && from < info.leafCount; ) {
    const limit = Math.min(INDEXER_LIMITS.leavesPerPage, info.leafCount - from);
    const page: LeavesPage = await getJson<LeavesPage>(`${root}/leaves?from=${from}&limit=${limit}`);
    const leaves = page.leaves.map(leafFromWire);
    scanner.ingest(page.from, leaves);
    // A priced settlement always has at least one output (its fills), so its leaves carry the mark.
    for (const l of leaves) if (l.settle && (l.settle.den[0] !== 0n || l.settle.den[1] !== 0n)) scanner.markPriced(l.settle.batchKey);
    from = page.leaves.length ? page.next : null;
  }
  let seen = nullifiersFrom;
  for (let from: number | null = nullifiersFrom; from != null && from < info.nullifierCount; ) {
    const limit = Math.min(INDEXER_LIMITS.nullifiersPerPage, info.nullifierCount - from);
    const page: NullifiersPage = await getJson<NullifiersPage>(`${root}/nullifiers?from=${from}&limit=${limit}`);
    if (page.from !== from) throw new Error(`nullifier page starts at ${page.from}, asked for ${from}`);
    for (const nf of page.nullifiers) spent.add(BigInt(nf));
    seen = page.from + page.nullifiers.length;
    from = page.nullifiers.length ? page.next : null;
  }
  if (scanner.tree.size !== info.leafCount) throw new Error("indexer returned fewer leaves than it advertised");
  if (seen !== info.nullifierCount) throw new Error("indexer returned a different number of nullifiers than it advertised");
  if (scanner.tree.root() !== BigInt(info.root)) throw new Error("local root != indexer root");
  if (opts.isKnownRoot && !(await opts.isKnownRoot(scanner.tree.root()))) throw new Error("the Pool doesn't know the indexer's root");
  return { info, nullifiersSeen: seen };
}
