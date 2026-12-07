/**
 * One key's view of the pool, rebuilt from Pool events over the RPC (no indexer, no per-note
 * queries). The RPC sees the same log range requests from every wallet.
 */
import type { PublicClient } from "viem";
import { type Account, type ChainCursor, type Hex, NoteScanner, type OwnedNote, type OwnedOrder, assetField, syncFromChain } from "@shorproof/sdk";

export class PoolWallet {
  private scanner: NoteScanner;
  private spent = new Set<bigint>();
  private cursor: ChainCursor | null = null;
  private lock: Promise<unknown> = Promise.resolve();

  /**
   * @param policyHash the only policy this wallet spends: 0 for the owner's plain notes, the
   *   agent's policy hash for an agent. Notes under any other policy are ignored.
   */
  constructor(
    readonly account: Account,
    private readonly client: PublicClient,
    private readonly pool: Hex,
    private readonly deployBlock: bigint,
    readonly policyHash: bigint,
    /** Pool v3: also follow batch orders and settlements. */
    private readonly batch = false,
  ) {
    this.scanner = this.fresh();
  }

  private fresh() {
    return new NoteScanner({ npk: this.account.spend.npk, nk: this.account.spend.nk, kemSecretKey: this.account.kem.secretKey });
  }

  /** Runs `fn` with no other wallet operation in between (so two swaps never pick the same note). */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  /** Bring the scanner up to the chain head (or at least `minBlock`). On any error, rebuild from scratch. */
  async sync(minBlock?: bigint): Promise<bigint> {
    for (let attempt = 1; ; attempt++) {
      try {
        this.cursor = await syncFromChain(this.client, this.pool, this.cursor ?? { deployBlock: this.deployBlock }, this.scanner, this.spent, { minBlock, batch: this.batch });
        return this.cursor.syncedBlock;
      } catch (e) {
        this.scanner = this.fresh();
        this.spent = new Set();
        this.cursor = null;
        if (attempt >= 4) throw e;
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }

  get tree() {
    return this.scanner.tree;
  }
  get usedTickets(): ReadonlySet<bigint> {
    return this.scanner.usedTickets;
  }

  /** This key's batch orders (Pool v3), rebuilt from chain data. */
  orders(): readonly OwnedOrder[] {
    return this.scanner.orders();
  }
  get pricedBatches(): ReadonlySet<bigint> {
    return this.scanner.pricedBatches;
  }

  /** Unspent notes this wallet may spend, optionally of one token. */
  spendable(token?: Hex): OwnedNote[] {
    const a = token ? assetField(token) : undefined;
    return this.scanner
      .unspent(this.spent)
      .filter((o) => o.note.policyHash === this.policyHash && (a === undefined || o.note.asset === a));
  }

  /** Spendable total per token address (lowercase 0x…40). */
  balances(): Map<Hex, { total: bigint; notes: number }> {
    const out = new Map<Hex, { total: bigint; notes: number }>();
    for (const o of this.spendable()) {
      const k = `0x${o.note.asset.toString(16).padStart(40, "0")}` as Hex;
      const cur = out.get(k) ?? { total: 0n, notes: 0 };
      out.set(k, { total: cur.total + o.note.value, notes: cur.notes + 1 });
    }
    return out;
  }
}

/**
 * Up to two notes covering `need`: the smallest single note that does, else the two largest if
 * together they do. Proofs take exactly two inputs; the caller pads with a zero-value note.
 */
export function selectInputs(notes: readonly OwnedNote[], need: bigint): OwnedNote[] | null {
  const byValue = [...notes].filter((o) => o.note.value > 0n).sort((a, b) => (a.note.value < b.note.value ? -1 : a.note.value > b.note.value ? 1 : 0));
  const single = byValue.find((o) => o.note.value >= need);
  if (single) return [single];
  if (byValue.length >= 2) {
    const [a, b] = byValue.slice(-2) as [OwnedNote, OwnedNote];
    if (a.note.value + b.note.value >= need) return [b, a];
  }
  return null;
}
