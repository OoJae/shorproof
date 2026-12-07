/**
 * Sealed order openings, per batch, persisted as JSON. Only the X-Wing-sealed bytes are stored;
 * they are opened in memory when a batch is settled, never written in the clear.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Hex } from "@shorproof/sdk";

export interface StoredOrder {
  pool: Hex;
  /** Unknown until the placing transaction's receipt is seen. */
  batchKey?: Hex;
  slot?: number;
  window?: string;
  tokenA: Hex;
  tokenB: Hex;
  route: Hex;
  /** The order commitment, hex. */
  commitment: Hex;
  sealed: Hex;
  txHash: Hex;
}

export interface OrderStore {
  all(): StoredOrder[];
  add(o: StoredOrder): void;
  update(txHash: Hex, patch: Partial<StoredOrder>): void;
  /** Drop every order of one batch (settled, or past its settle period). */
  dropBatch(pool: Hex, batchKey: Hex): void;
  dropTx(txHash: Hex): void;
}

export class MemoryOrderStore implements OrderStore {
  protected orders: StoredOrder[] = [];
  all(): StoredOrder[] {
    return this.orders.map((o) => ({ ...o }));
  }
  add(o: StoredOrder): void {
    if (this.orders.some((x) => x.txHash === o.txHash)) return;
    this.orders.push({ ...o });
    this.persist();
  }
  update(txHash: Hex, patch: Partial<StoredOrder>): void {
    this.orders = this.orders.map((o) => (o.txHash === txHash ? { ...o, ...patch } : o));
    this.persist();
  }
  dropBatch(pool: Hex, batchKey: Hex): void {
    this.orders = this.orders.filter((o) => !(o.pool === pool && o.batchKey === batchKey));
    this.persist();
  }
  dropTx(txHash: Hex): void {
    this.orders = this.orders.filter((o) => o.txHash !== txHash);
    this.persist();
  }
  protected persist(): void {}
}

export class FileOrderStore extends MemoryOrderStore {
  private readonly file: string;
  constructor(dir: string) {
    super();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "orders.json");
    if (existsSync(this.file)) this.orders = JSON.parse(readFileSync(this.file, "utf8")) as StoredOrder[];
  }
  protected override persist(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.orders), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
