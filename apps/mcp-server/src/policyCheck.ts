/**
 * The agent policy, re-checked before proving. The swap circuit enforces every rule anyway (a
 * proof outside the policy can't be made); this turns "proof failed" into a clear reason and
 * stops the agent from burning a day's ticket on a doomed attempt.
 */
import { type AgentPolicySpec, type Hex, epochTicket, routeField, hexToBytes } from "@shorproof/sdk";
import { formatAmount } from "./amounts";

export interface PolicyContext {
  policy: AgentPolicySpec;
  nk: bigint;
  usedTickets: ReadonlySet<bigint>;
}

export interface AgentSwapIntent {
  tokenIn: Hex;
  tokenOut: Hex;
  amountIn: bigint;
  fee: bigint;
  route: Hex;
  epoch: number;
}

export type PolicyVerdict = { ok: true; ticketK: bigint } | { ok: false; reason: string };

/** The lowest unused ticket index for `epoch`, or null if today's tickets are used up. */
export function freeTicket(ctx: PolicyContext, epoch: number): bigint | null {
  for (let k = 0n; k < BigInt(ctx.policy.ticketsPerEpoch); k++) {
    if (!ctx.usedTickets.has(epochTicket(ctx.nk, epoch, k))) return k;
  }
  return null;
}

export function ticketsUsed(ctx: PolicyContext, epoch: number): number {
  let n = 0;
  for (let k = 0n; k < BigInt(ctx.policy.ticketsPerEpoch); k++) if (ctx.usedTickets.has(epochTicket(ctx.nk, epoch, k))) n++;
  return n;
}

export function checkAgentSwap(ctx: PolicyContext, s: AgentSwapIntent): PolicyVerdict {
  const p = ctx.policy;
  const tin = s.tokenIn.toLowerCase();
  const tout = s.tokenOut.toLowerCase();
  if (s.epoch > p.expiryEpoch) return { ok: false, reason: "the agent's policy has expired; the owner must issue a new one" };
  const cap = p.assets.find((a) => a.token.toLowerCase() === tin);
  if (!cap) return { ok: false, reason: "the policy doesn't allow selling this token" };
  if (!p.assets.some((a) => a.token.toLowerCase() === tout)) return { ok: false, reason: "the policy doesn't allow buying this token" };
  if (s.amountIn > cap.maxIn) return { ok: false, reason: `the policy caps each sale of this token at ${formatAmount(cap.maxIn)}` };
  if (s.fee > cap.maxFee) return { ok: false, reason: "the relayer's fee is above the policy's fee cap" };
  const rf = routeField(hexToBytes(s.route));
  if (!p.routes.some((r) => routeField(hexToBytes(r)) === rf)) return { ok: false, reason: "the policy doesn't allow this route" };
  const k = freeTicket(ctx, s.epoch);
  if (k === null) return { ok: false, reason: `all ${p.ticketsPerEpoch} of today's swaps are used; tickets reset at 00:00 UTC` };
  return { ok: true, ticketK: k };
}
