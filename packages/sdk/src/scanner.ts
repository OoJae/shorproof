/**
 * Wallet-side scanning. A client downloads every leaf and every spent nullifier from an
 * indexer (the same bytes every client gets), rebuilds the tree, trial-decrypts each
 * ciphertext and checks spends locally. It never asks anyone about a single note.
 *
 * The indexer is untrusted. It can withhold data (you'd miss a note, or try to spend one
 * that's already spent and see the proof revert), but it can't make you accept a wrong
 * tree: check the local root with `Pool.isKnownRoot` before proving.
 */
import { openNote, sealNote } from "./crypto/kem";
import { bytesToHex, hexToBytes, type Hex } from "./joinsplit";
import { type Note, noteCommitment, nullifier } from "./notes";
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

/** Incremental scanner: feed it leaves in order; it keeps the tree and the notes that are ours. */
export class NoteScanner {
  readonly tree = new MerkleTree();
  private readonly mine: OwnedNote[] = [];

  constructor(private readonly keys: ScanKeys) {}

  /** Append leaves starting at `from`, which must equal the current tree size. */
  ingest(from: number, leaves: readonly { cm: bigint; ct: Uint8Array }[]): void {
    if (from !== this.tree.size) throw new Error(`leaf gap: have ${this.tree.size}, got page from ${from}`);
    for (const { cm, ct } of leaves) {
      const position = this.tree.insert(cm);
      const note = tryOpen(this.keys.kemSecretKey, this.keys.npk, ct, cm);
      if (note) this.mine.push({ note, position, cm, nullifier: nullifier(this.keys.nk, cm, position) });
    }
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

export interface LeavesPage {
  from: number;
  leaves: { cm: Hex; ct: Hex }[];
  next: number | null;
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
    scanner.ingest(page.from, page.leaves.map((l) => ({ cm: BigInt(l.cm), ct: hexToBytes(l.ct) })));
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
