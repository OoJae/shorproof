/**
 * What auto-approved sells added up to over the last 24 hours, per token, so a model can't drain a
 * balance in many swaps that are each under the auto-approve size. Kept in a small file next to
 * the config, so restarting the server doesn't reset it. Sells a human approved aren't counted.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const WINDOW_SECONDS = 86_400;

interface Entry {
  t: number;
  symbol: string;
  amount: string;
}

export class AutoApproveLedger {
  constructor(
    private readonly path: string,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  private read(): Entry[] {
    if (!existsSync(this.path)) return [];
    try {
      const all = JSON.parse(readFileSync(this.path, "utf8")) as Entry[];
      if (!Array.isArray(all)) throw new Error("not a list");
      const cutoff = this.now() - WINDOW_SECONDS;
      return all.filter((e) => typeof e.t === "number" && e.t > cutoff && typeof e.symbol === "string" && /^\d+$/.test(e.amount));
    } catch {
      // A damaged ledger must not read as "nothing spent": refuse auto-approval until it's fixed.
      throw new Error(`${this.path} is damaged; delete it to reset the 24-hour auto-approve total`);
    }
  }

  private write(entries: Entry[]): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  /** Total auto-approved for `symbol` in the last 24 hours (raw units). */
  spent(symbol: string): bigint {
    return this.read()
      .filter((e) => e.symbol === symbol)
      .reduce((s, e) => s + BigInt(e.amount), 0n);
  }

  /** Records a sell; returns a function that removes it again (when the relayer refused it). */
  record(symbol: string, amount: bigint): () => void {
    const entry: Entry = { t: this.now(), symbol, amount: amount.toString() };
    this.write([...this.read(), entry]);
    return () => {
      const all = this.read();
      const i = all.findIndex((e) => e.t === entry.t && e.symbol === symbol && e.amount === entry.amount);
      if (i >= 0) all.splice(i, 1);
      this.write(all);
    };
  }
}
