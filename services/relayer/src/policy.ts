import { RelayError, type RelayTransaction } from "@shorproof/sdk";
import type { RelayerConfig } from "./config";

/** Business rules a relayer applies before it spends any gas. Pure: easy to test. */
export function checkPolicy(t: RelayTransaction, cfg: RelayerConfig, relayerAddress: string, nowSeconds: number): void {
  if (t.relayer !== relayerAddress.toLowerCase()) {
    throw new RelayError(422, `relayer must be ${relayerAddress} (the fee is bound to it in the proof)`);
  }
  const min = cfg.minFees[t.token] ?? cfg.defaultMinFee;
  if (t.fee < min) throw new RelayError(422, `fee below minimum ${min} for ${t.token}`);
  if (t.deadline < BigInt(nowSeconds + cfg.minDeadlineSeconds)) {
    throw new RelayError(422, `deadline must be at least ${cfg.minDeadlineSeconds}s in the future`);
  }
  if (t.publicOut !== 0n && t.recipient === "0x0000000000000000000000000000000000000000") {
    throw new RelayError(422, "unshield needs a recipient");
  }
}
