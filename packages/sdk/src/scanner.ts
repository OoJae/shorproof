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

  constructor(private readonly keys: ScanKeys) {}

  /** Append leaves starting at `from`, which must equal the current tree size. */
  ingest(from: number, leaves: readonly LeafInput[]): void {
    if (from !== this.tree.size) throw new Error(`leaf gap: have ${this.tree.size}, got page from ${from}`);
    for (const { cm, ct, swap } of leaves) {
      const position = this.tree.insert(cm);
      let note: Note | null = null;
      if (swap) {
        this.usedTickets.add(swap.ticket);
        note = this.openSwapLeaf(swap, cm);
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

  /** The change or output note of a swap that spent one of our notes, if `cm` is one of them. */
  private openSwapLeaf(sw: SwapLeafInfo, cm: bigint): Note | null {
    const input = this.byNullifier.get(sw.nullifiers[0]) ?? this.byNullifier.get(sw.nullifiers[1]);
    if (!input) return null;
    const nf0 = sw.nullifiers[0];
    // From the hint, not from our inputs: the other input may be a note we never saw.
    const changeValue = recoverChangeValue(this.keys.nk, nf0, sw.changeHint);
    const amountOut = sw.amountOut >= 0n && sw.amountOut <= MAX_VALUE ? sw.amountOut : 0n;
    const { change, out } = swapOutputs(this.keys, nf0, input.note.policyHash, sw.assetIn, changeValue ?? 0n, sw.assetOut, amountOut);
    if (changeValue !== null && noteCommitment(change) === cm) return change;
    if (amountOut === sw.amountOut && noteCommitment(out) === cm) return out;
    return null;
  }

  owned(): readonly OwnedNote[] {
    return this.mine;
  }

  /** Notes with value whose nullifier isn't in the spent set. */
  unspent(spent: ReadonlySet<bigint>): OwnedNote[] {
    return this.mine.filter((o) => o.note.value > 0n && !spent.has(o.nullifier));
  }
}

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

/**
 * Pull everything new from an indexer into `scanner` and `spent`. Reads only up to the
 * counts in one `/info` snapshot, so leaves and nullifiers describe the same moment.
 */
export async function syncFromIndexer(
  base: string,
  scanner: NoteScanner,
  spent: Set<bigint>,
  nullifiersFrom = 0,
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
  return { info, nullifiersSeen: seen };
}
