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
 */
import { openNote, sealNote } from "./crypto/kem";
import { FIELD_MODULUS } from "./crypto/poseidon2";
import { bytesToHex, hexToBytes, type Hex } from "./joinsplit";
import { MAX_VALUE, type Note, noteCommitment, nullifier } from "./notes";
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

/** One leaf: a ciphertext (shield, transfer) or swap data (swap outputs). */
export interface LeafInput {
  cm: bigint;
  ct?: Uint8Array;
  swap?: SwapLeafInfo;
}

/** Incremental scanner: feed it leaves in order; it keeps the tree and the notes that are ours. */
export class NoteScanner {
  readonly tree = new MerkleTree();
  /** Every epoch ticket any swap has used (public data): an agent picks an unused k from these. */
  readonly usedTickets = new Set<bigint>();
  private readonly mine: OwnedNote[] = [];
  private readonly byNullifier = new Map<bigint, OwnedNote>();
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
    for (const { cm, ct, swap } of leaves) {
      const leg = this.swapLeg(swap);
      const position = this.tree.insert(cm);
      let note: Note | null = null;
      if (swap && leg !== null) {
        this.usedTickets.add(swap.ticket);
        this.pendingSwap = leg === 0 ? swapKey(swap) : null;
        note = this.openSwapLeaf(swap, cm, leg);
      } else if (ct && ct.length > 0) {
        note = tryOpen(this.keys.kemSecretKey, this.keys.npk, ct, cm);
      }
      if (note) {
        const owned = { note, position, cm, nullifier: nullifier(this.keys.nk, cm, position) };
        this.mine.push(owned);
        this.byNullifier.set(owned.nullifier, owned);
      }
    }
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

export interface LeavesPage {
  from: number;
  /** `ct` is "0x" for swap leaves, which carry `swap` instead. */
  leaves: { cm: Hex; ct: Hex; swap?: SwapLeafWire }[];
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
}

/**
 * Pull everything new from an indexer into `scanner` and `spent`. Reads only up to the
 * counts in one `/info` snapshot, so leaves and nullifiers describe the same moment.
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
  for (let from: number | null = scanner.tree.size; from != null && from < info.leafCount; ) {
    const limit = Math.min(INDEXER_LIMITS.leavesPerPage, info.leafCount - from);
    const page: LeavesPage = await getJson<LeavesPage>(`${root}/leaves?from=${from}&limit=${limit}`);
    scanner.ingest(
      page.from,
      page.leaves.map((l) => (l.swap ? { cm: BigInt(l.cm), swap: swapFromWire(l.swap) } : { cm: BigInt(l.cm), ct: hexToBytes(l.ct) })),
    );
    from = page.leaves.length ? page.next : null;
  }
  let seen = nullifiersFrom;
  for (let from: number | null = nullifiersFrom; from != null && from < info.nullifierCount; ) {
    const limit = Math.min(INDEXER_LIMITS.nullifiersPerPage, info.nullifierCount - from);
    const page: NullifiersPage = await getJson<NullifiersPage>(`${root}/nullifiers?from=${from}&limit=${limit}`);
    for (const nf of page.nullifiers) spent.add(BigInt(nf));
    seen = page.from + page.nullifiers.length;
    from = page.nullifiers.length ? page.next : null;
  }
  if (scanner.tree.size !== info.leafCount) throw new Error("indexer returned fewer leaves than it advertised");
  if (scanner.tree.root() !== BigInt(info.root)) throw new Error("local root != indexer root");
  if (opts.isKnownRoot && !(await opts.isKnownRoot(scanner.tree.root()))) throw new Error("the Pool doesn't know the indexer's root");
  return { info, nullifiersSeen: seen };
}
