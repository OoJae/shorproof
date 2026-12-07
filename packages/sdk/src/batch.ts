/**
 * Sealed-size batch auctions (docs/BATCH.md, contracts/src/BatchPool.sol).
 *
 *   order = P2(T_ORDER, out_partial, side, amount_in, min_out, fee)
 *   hint  = amount_in + min_out * 2^112 + P2(T_ORDER_HINT, nk, nf_0)  (mod p)
 *
 * An order (circuits/order) spends notes like a swap but publishes only `order` and `hint`. The
 * solver learns each opening off-chain, plans the batch (`planBatch`) and proves the settlement
 * (circuits/batch, `buildSettlement`). The output of every order, filled or refunded, completes
 * out_partial = P2(T_PNOTE, npk, P2(T_SWAP_RHO, nk, nf_0, 1), policy), so it belongs to the owner.
 */
import { openNote, sealNote } from "./crypto/kem";
import { FIELD_MODULUS, poseidon2Hash } from "./crypto/poseidon2";
import { bytesToHex, hexToBytes, type Hex, type NoirInputs, type SpendInput } from "./joinsplit";
import { completeCommitment, type SpendingKeys } from "./notes";
import type { AgentPolicy } from "./policy";
import { buildSwap, swapExtHash } from "./swap";
import type { MerkleTree } from "./tree";

export const T_ORDER = 0x5350000dn;
export const T_ORDER_HINT = 0x5350000en;
/** Order amounts and fees are below 2^112 (circuits/order), like the Pool's accounted balances. */
export const MAX_ORDER_AMOUNT = 1n << 112n;
export const BATCH_SLOTS = 16;
export const BATCH_WINDOW_SECONDS = 600n;
export const SETTLE_PERIOD_SECONDS = 3_600n;
export const PRICE_TOLERANCE_BPS = 10n;
export const MAX_SURPLUS_BPS = 50n;
export const MAX_ROUND_TRIP_BPS = 200n;
const ZERO_ADDRESS: Hex = "0x0000000000000000000000000000000000000000";

/** What an order does. side = false sells tokenA for tokenB; true sells tokenB for tokenA. */
export interface OrderTerms {
  side: boolean;
  amountIn: bigint;
  minOut: bigint;
  fee: bigint;
}

/** Everything the solver (or a refund) needs to settle one order. */
export interface OrderOpening extends OrderTerms {
  outPartial: bigint;
}

export const orderCommitment = (o: OrderOpening): bigint =>
  poseidon2Hash([T_ORDER, o.outPartial, o.side ? 1n : 0n, o.amountIn, o.minOut, o.fee]);

export const orderHintMask = (nk: bigint, nf0: bigint): bigint => poseidon2Hash([T_ORDER_HINT, nk, nf0]);

export const orderHint = (nk: bigint, nf0: bigint, amountIn: bigint, minOut: bigint): bigint =>
  (amountIn + minOut * MAX_ORDER_AMOUNT + orderHintMask(nk, nf0)) % FIELD_MODULUS;

/** amount_in and min_out from a published hint, knowing nk. Null if it wasn't made with this nk. */
export function openOrderHint(nk: bigint, nf0: bigint, hint: bigint): { amountIn: bigint; minOut: bigint } | null {
  const packed = (((hint - orderHintMask(nk, nf0)) % FIELD_MODULUS) + FIELD_MODULUS) % FIELD_MODULUS;
  const amountIn = packed % MAX_ORDER_AMOUNT;
  const minOut = packed / MAX_ORDER_AMOUNT;
  if (minOut >= MAX_ORDER_AMOUNT || amountIn === 0n || minOut === 0n) return null;
  return { amountIn, minOut };
}

// ------------------------------------------------------------------ openings for the solver

/** outPartial | side | amountIn | minOut | fee, 32 bytes each. */
export const ORDER_OPENING_BYTES = 160;

const word32 = (x: bigint): Uint8Array => hexToBytes(x.toString(16).padStart(64, "0"));

export function encodeOrderOpening(o: OrderOpening): Uint8Array {
  const out = new Uint8Array(ORDER_OPENING_BYTES);
  [o.outPartial, o.side ? 1n : 0n, o.amountIn, o.minOut, o.fee].forEach((x, i) => out.set(word32(x), 32 * i));
  return out;
}

/** Null unless every field is canonical: a field element, a 0/1 side and amounts below 2^112. */
export function decodeOrderOpening(b: Uint8Array): OrderOpening | null {
  if (b.length !== ORDER_OPENING_BYTES) return null;
  const w = (i: number) => BigInt(bytesToHex(b.subarray(32 * i, 32 * i + 32)));
  const [outPartial, side, amountIn, minOut, fee] = [0, 1, 2, 3, 4].map(w) as [bigint, bigint, bigint, bigint, bigint];
  if (outPartial >= FIELD_MODULUS || side > 1n) return null;
  if (amountIn === 0n || minOut === 0n || amountIn >= MAX_ORDER_AMOUNT || minOut >= MAX_ORDER_AMOUNT || fee >= MAX_ORDER_AMOUNT) return null;
  return { outPartial, side: side === 1n, amountIn, minOut, fee };
}

/**
 * Seal an order's opening to a solver's X-Wing key (RelayerInfo.solver.kemPublicKey), bound to the
 * order commitment. Only that solver can read it; nothing about it goes on-chain. Never send an
 * opening any other way: over TLS alone it is open to harvest-now-decrypt-later.
 */
export const sealOrderOpening = (solverKemPublicKey: Uint8Array, o: OrderOpening): Uint8Array =>
  sealNote(solverKemPublicKey, encodeOrderOpening(o), word32(orderCommitment(o)));

/** The opening in `sealed`, if it decrypts with the solver key AND hashes to `commitment`. */
export function openSealedOrder(solverKemSecretKey: Uint8Array, sealed: Uint8Array, commitment: bigint): OrderOpening | null {
  if (commitment <= 0n || commitment >= FIELD_MODULUS) return null;
  const pt = openNote(solverKemSecretKey, sealed, word32(commitment));
  const o = pt ? decodeOrderOpening(pt) : null;
  return o && orderCommitment(o) === commitment ? o : null;
}

// ------------------------------------------------------------------ placing an order

export interface OrderRequest extends OrderTerms {
  keys: SpendingKeys;
  tree: MerkleTree;
  /** The pair as field elements of the token addresses; tokenA < tokenB. */
  tokenA: bigint;
  tokenB: bigint;
  inputs: [SpendInput, SpendInput];
  route: Uint8Array;
  epoch: number;
  ticketK: bigint;
  agent?: { ownerNpk: bigint; policy: AgentPolicy };
  ext: { chainId: bigint; pool: Hex; deadline: bigint };
}

export interface OrderPublic {
  root: bigint;
  nullifiers: [bigint, bigint];
  changeCommitment: bigint;
  changeHint: bigint;
  commitment: bigint;
  hint: bigint;
  tokenA: bigint;
  tokenB: bigint;
  route: bigint;
  epoch: number;
  ticket: bigint;
  extHash: bigint;
}

/**
 * The order witness. The spend part (inputs, change, policy, ticket) is exactly a swap's, so it is
 * built by `buildSwap` and its checks; the order replaces the public trade with a commitment.
 */
export function buildOrder(req: OrderRequest): {
  public: OrderPublic;
  opening: OrderOpening;
  changeValue: bigint;
  inputs: NoirInputs;
  proverToml: string;
} {
  const { tokenA, tokenB, side, amountIn, minOut, fee } = req;
  if (tokenA >= tokenB) throw new Error("tokenA must be below tokenB");
  for (const [v, name] of [[amountIn, "amount"], [minOut, "limit"], [fee, "fee"]] as const) {
    if (v < 0n || v >= MAX_ORDER_AMOUNT) throw new Error(`order ${name} must be below 2^112`);
  }
  if (amountIn === 0n || minOut === 0n) throw new Error("order amount and limit must be positive");
  const [assetIn, assetOut] = side ? [tokenB, tokenA] : [tokenA, tokenB];
  const swap = buildSwap({
    keys: req.keys,
    tree: req.tree,
    assetIn,
    assetOut,
    inputs: req.inputs,
    amountIn,
    minAmountOut: minOut,
    fee,
    route: req.route,
    epoch: req.epoch,
    ticketK: req.ticketK,
    agent: req.agent,
    ext: { ...req.ext, relayer: ZERO_ADDRESS },
  });
  const s = swap.public;
  const opening: OrderOpening = { outPartial: s.outPartial, side, amountIn, minOut, fee };
  const pub: OrderPublic = {
    root: s.root,
    nullifiers: s.nullifiers,
    changeCommitment: s.changeCommitment,
    changeHint: s.changeHint,
    commitment: orderCommitment(opening),
    hint: orderHint(req.keys.nk, s.nullifiers[0], amountIn, minOut),
    tokenA,
    tokenB,
    route: s.route,
    epoch: s.epoch,
    ticket: s.ticket,
    extHash: s.extHash,
  };

  const f = (x: bigint) => `0x${x.toString(16)}`;
  const d = (x: bigint | number) => x.toString();
  const sw = swap.inputs as unknown as Record<string, unknown>;
  const noir = {
    root: f(pub.root),
    nullifiers: pub.nullifiers.map(f),
    change_commitment: f(pub.changeCommitment),
    change_hint: f(pub.changeHint),
    commitment: f(pub.commitment),
    hint: f(pub.hint),
    token_a: f(tokenA),
    token_b: f(tokenB),
    route: f(pub.route),
    epoch: d(pub.epoch),
    ticket: f(pub.ticket),
    ext_hash: f(pub.extHash),
    sk: sw.sk,
    in_values: sw.in_values,
    in_rhos: sw.in_rhos,
    in_positions: sw.in_positions,
    in_paths: sw.in_paths,
    note_policy: sw.note_policy,
    change_value: sw.change_value,
    side,
    amount_in: d(amountIn),
    min_out: d(minOut),
    fee: d(fee),
    ticket_k: sw.ticket_k,
    owner_npk: sw.owner_npk,
    policy_slots: sw.policy_slots,
  } as Record<string, unknown>;
  const policy = sw.policy as Record<string, string | string[]>;
  const toml = [
    "# Generated by @shorproof/sdk buildOrder. Witness: contains secrets; never commit real ones.",
    ...Object.entries(noir).map(([k, v]) => `${k} = ${tomlValue(v as TomlValue)}`),
    "",
    "[policy]",
    ...Object.entries(policy).map(([k, v]) => `${k} = ${tomlValue(v)}`),
  ].join("\n");
  return {
    public: pub,
    opening,
    changeValue: swap.changeValue,
    inputs: { ...noir, policy } as unknown as NoirInputs,
    proverToml: toml + "\n",
  };
}

/** The 13 public inputs of circuits/order, in order. */
export const orderPublicInputsArray = (p: OrderPublic): bigint[] => [
  p.root,
  p.nullifiers[0],
  p.nullifiers[1],
  p.changeCommitment,
  p.changeHint,
  p.commitment,
  p.hint,
  p.tokenA,
  p.tokenB,
  p.route,
  BigInt(p.epoch),
  p.ticket,
  p.extHash,
];

// ------------------------------------------------------------------ clearing

/** A priced settlement's numbers, as BatchTx carries them. Index 0 = A sellers, 1 = B sellers. */
export interface ClearingInput {
  filled: [bigint, bigint];
  fees: [bigint, bigint];
  /** The AMM side: true sells tokenA for tokenB. */
  sellA: boolean;
  delta: bigint;
  ammOut: bigint;
}

/** Per side: a filled order selling x gets floor(x * num / den). den = 0: no price. */
export interface Ratios {
  num: [bigint, bigint];
  den: [bigint, bigint];
}

export const NO_PRICE: Ratios = { num: [0n, 0n], den: [0n, 0n] };

/**
 * The ratios BatchPool._clearing computes, with its checks. Throws where the Pool would revert
 * (BadClearing, PriceNotUniform). `roundTripBps` is the adapter's roundTripFeeBps(route), which
 * bounds how far the price may favour the AMM side (capped at MAX_ROUND_TRIP_BPS like the Pool).
 */
export function clearingRatios(c: ClearingInput, roundTripBps: bigint): Ratios {
  const hi = c.sellA ? 0 : 1;
  const lo = 1 - hi;
  const xh = c.filled[hi]!;
  const xl = c.filled[lo]!;
  const { delta, ammOut: out } = c;
  for (const v of [xh, xl, c.fees[0], c.fees[1], delta, out]) {
    if (v < 0n || v >= MAX_ORDER_AMOUNT) throw new Error("BadClearing: amount out of range");
  }
  if (xh === 0n || delta === 0n || delta > xh || out === 0n) throw new Error("BadClearing");
  if (xl === 0n && delta !== xh) throw new Error("BadClearing: one-sided batches trade everything");
  const rh = xh - delta;
  const rl = xl + out;
  const e = xl * delta - out * rh;
  const spread = roundTripBps > MAX_ROUND_TRIP_BPS ? MAX_ROUND_TRIP_BPS : roundTripBps;
  // E > 0 favours the AMM side: the other side may lose up to the round trip against 1 / q.
  // E < 0 favours the other side: the AMM side must still get q, within the tolerance.
  if (e >= 0n ? e * 10_000n > delta * xl * (PRICE_TOLERANCE_BPS + spread) : -e * 10_000n > out * xh * PRICE_TOLERANCE_BPS) {
    throw new Error("PriceNotUniform");
  }
  const r: Ratios = { num: [0n, 0n], den: [0n, 0n] };
  r.num[hi] = rl;
  r.den[hi] = xh;
  [r.num[lo], r.den[lo]] = xl !== 0n ? [rh, xl] : [xh, rl];
  return r;
}

export const fillAmount = (x: bigint, num: bigint, den: bigint): bigint => (den === 0n ? 0n : (x * num) / den);

/** Settlement status per slot, as circuits/batch encodes it. */
export const Status = { Skip: 0, Fill: 1, Refund: 2 } as const;
export type Status = (typeof Status)[keyof typeof Status];

/** The note commitment a settled order gets (0 for a skip). Mirrors circuits/batch. */
export function settlementOutput(
  o: OrderOpening,
  status: Status,
  r: Ratios,
  tokenA: bigint,
  tokenB: bigint,
): bigint {
  if (status === Status.Skip) return 0n;
  const k = o.side ? 1 : 0;
  const [tokenIn, tokenOut] = o.side ? [tokenB, tokenA] : [tokenA, tokenB];
  const den = r.den[k]!;
  if (status === Status.Fill) {
    const q = fillAmount(o.amountIn, r.num[k]!, den);
    if (den === 0n || q < o.minOut || q === 0n) throw new Error("fill below the order's limit");
    return completeCommitment(o.outPartial, tokenOut, q);
  }
  if (den !== 0n && fillAmount(o.amountIn, r.num[k]!, den) >= o.minOut) throw new Error("refund of a fillable order");
  return completeCommitment(o.outPartial, tokenIn, den !== 0n ? o.amountIn : o.amountIn + o.fee);
}

// ------------------------------------------------------------------ the solver

/** What the AMM returns for `amountIn` of the side being sold (an eth_call quote in practice). */
export type Quote = (sellA: boolean, amountIn: bigint) => Promise<bigint> | bigint;

export interface BatchPlan extends ClearingInput, Ratios {
  status: Status[];
}

/**
 * Plan a priced settlement for `orders` (by slot; null = no opening, skipped). Starts with every
 * order filled, then repeatedly refunds the most demanding order whose limit fails at the batch
 * price, until every fill meets its limit. A refunded order whose limit would be met at the final
 * price (the price moved when it left) is skipped instead: its owner can cancel it fee-free.
 * Returns null when nothing can be filled.
 *
 * `bufferBps` lowers the proven AMM output below the quote, so a slightly worse pool state still
 * settles; the Pool keeps any excess, at most MAX_SURPLUS_BPS.
 */
export async function planBatch(
  orders: (OrderOpening | null)[],
  quote: Quote,
  roundTripBps: bigint,
  bufferBps = 5n,
): Promise<BatchPlan | null> {
  if (orders.length > BATCH_SLOTS) throw new Error("too many slots");
  const status: Status[] = orders.map((o) => (o ? Status.Fill : Status.Skip));
  for (let round = 0; round <= orders.length; round++) {
    const filled: [bigint, bigint] = [0n, 0n];
    orders.forEach((o, i) => {
      if (o && status[i] === Status.Fill) filled[o.side ? 1 : 0] += o.amountIn;
    });
    if (filled[0] === 0n && filled[1] === 0n) return null;
    const clearing = await clearResidual(filled, quote, roundTripBps, bufferBps);
    const r = clearingRatios({ ...clearing, filled, fees: [0n, 0n] }, roundTripBps);

    // The most demanding fill that misses its limit (lowest q / minOut) leaves first.
    let worst = -1;
    let worstScore = 0;
    orders.forEach((o, i) => {
      if (!o || status[i] !== Status.Fill) return;
      const k = o.side ? 1 : 0;
      const q = fillAmount(o.amountIn, r.num[k]!, r.den[k]!);
      if (q >= o.minOut && q > 0n) return;
      const score = Number(q) / Number(o.minOut);
      if (worst < 0 || score < worstScore) [worst, worstScore] = [i, score];
    });
    if (worst >= 0) {
      status[worst] = Status.Refund;
      continue;
    }

    const fees: [bigint, bigint] = [0n, 0n];
    orders.forEach((o, i) => {
      if (!o || status[i] === Status.Skip) return;
      const k = o.side ? 1 : 0;
      if (status[i] === Status.Refund && fillAmount(o.amountIn, r.num[k]!, r.den[k]!) >= o.minOut) {
        status[i] = Status.Skip;
        return;
      }
      if (r.den[k] !== 0n) fees[k] += o.fee;
    });
    return { ...clearing, filled, fees, ...r, status };
  }
  throw new Error("planBatch did not converge");
}

/**
 * The AMM side, `delta` and proven `ammOut` for a priced settlement:
 * - one side empty: all of the other goes to the AMM;
 * - one side heavy (more than the other absorbs at the AMM's price): the residual where both sides
 *   get the AMM's average price, filled[l] * delta = ammOut * (filled[h] - delta);
 * - neither (the batch's ratio is inside the AMM's spread): a tiny residual, just enough to anchor
 *   the price, in whichever direction tilts the price least.
 */
export async function clearResidual(
  filled: [bigint, bigint],
  quote: Quote,
  roundTripBps: bigint,
  bufferBps = 5n,
): Promise<{ sellA: boolean; delta: bigint; ammOut: bigint }> {
  const proven = async (sellA: boolean, d: bigint) => ((await quote(sellA, d)) * (10_000n - bufferBps)) / 10_000n;
  const valid = (sellA: boolean, delta: bigint, ammOut: bigint) => {
    try {
      clearingRatios({ filled, fees: [0n, 0n], sellA, delta, ammOut }, roundTripBps);
      return true;
    } catch {
      return false;
    }
  };
  const [xa, xb] = filled;
  if (xb === 0n) return { sellA: true, delta: xa, ammOut: await proven(true, xa) };
  if (xa === 0n) return { sellA: false, delta: xb, ammOut: await proven(false, xb) };

  // Heavy: xl / xh is below the AMM's price for a small trade (a millionth of the side; a
  // 1-wei quote could round to 0). g(d) = xl * d - out(d) * (xh - d) is then negative for small d
  // and xl * xh > 0 at d = xh: bisect for its root.
  for (const sellA of [true, false]) {
    const [xh, xl] = sellA ? [xa, xb] : [xb, xa];
    const probe = xh / 1_000_000n || 1n;
    if (xl * probe >= (await proven(sellA, probe)) * xh) continue;
    const g = async (d: bigint) => xl * d - (await proven(sellA, d)) * (xh - d);
    let lo = 0n;
    let hi = xh;
    for (let i = 0; i < 256 && hi - lo > 1n; i++) {
      const mid = (lo + hi) / 2n;
      if ((await g(mid)) < 0n) lo = mid;
      else hi = mid;
    }
    for (const delta of [hi, lo]) {
      if (delta === 0n) continue;
      const ammOut = await proven(sellA, delta);
      if (valid(sellA, delta, ammOut)) return { sellA, delta, ammOut };
    }
  }

  // Inside the spread: a residual of 0.01% of the side (more if that rounds badly).
  let best: { sellA: boolean; delta: bigint; ammOut: bigint; tilt: number } | null = null;
  for (const sellA of [true, false]) {
    const [xh, xl] = sellA ? [xa, xb] : [xb, xa];
    for (const div of [10_000n, 1_000n, 100n]) {
      const delta = xh / div || 1n;
      const ammOut = await proven(sellA, delta);
      if (ammOut === 0n || !valid(sellA, delta, ammOut)) continue;
      const tilt = Number(xl * delta - ammOut * (xh - delta)) / Number(delta * xl);
      if (!best || tilt < best.tilt) best = { sellA, delta, ammOut, tilt };
      break;
    }
  }
  if (best) return { sellA: best.sellA, delta: best.delta, ammOut: best.ammOut };
  throw new Error("PriceNotUniform: no residual within tolerance (amounts too small?)");
}

// ------------------------------------------------------------------ the settlement witness

export interface SettlementRequest {
  tokenA: bigint;
  tokenB: bigint;
  /** The batch's order commitment per slot as the Pool passes them: 0 for empty or closed slots. */
  orders: bigint[];
  /** Openings for the slots this settlement touches (others are skipped). */
  openings: (OrderOpening | null)[];
  status: Status[];
  filled: [bigint, bigint];
  fees: [bigint, bigint];
  ratios: Ratios;
  ext: { chainId: bigint; pool: Hex; relayer: Hex; deadline: bigint };
}

export interface SettlementPublic {
  tokenA: bigint;
  tokenB: bigint;
  filled: [bigint, bigint];
  fees: [bigint, bigint];
  num: [bigint, bigint];
  den: [bigint, bigint];
  extHash: bigint;
  orders: bigint[];
  outputs: bigint[];
}

export function buildSettlement(req: SettlementRequest): {
  public: SettlementPublic;
  inputs: NoirInputs;
  proverToml: string;
} {
  const pad = <T>(xs: T[], fill: T): T[] => {
    if (xs.length > BATCH_SLOTS) throw new Error("too many slots");
    return [...xs, ...Array(BATCH_SLOTS - xs.length).fill(fill)];
  };
  const orders = pad(req.orders, 0n);
  const openings = pad(req.openings, null);
  const status = pad(req.status, Status.Skip);
  const outputs = openings.map((o, i) => {
    if (status[i] === Status.Skip) return 0n;
    if (!o) throw new Error(`slot ${i}: no opening`);
    if (orderCommitment(o) !== orders[i]) throw new Error(`slot ${i}: opening doesn't match the order (closed?)`);
    return settlementOutput(o, status[i]!, req.ratios, req.tokenA, req.tokenB);
  });
  const pub: SettlementPublic = {
    tokenA: req.tokenA,
    tokenB: req.tokenB,
    filled: req.filled,
    fees: req.fees,
    num: req.ratios.num,
    den: req.ratios.den,
    extHash: swapExtHash(req.ext),
    orders,
    outputs,
  };
  if (pub.extHash === 0n) throw new Error("ext_hash is zero; change the deadline");

  const f = (x: bigint) => `0x${x.toString(16)}`;
  const d = (x: bigint | number) => x.toString();
  const blank: OrderOpening = { outPartial: 0n, side: false, amountIn: 0n, minOut: 0n, fee: 0n };
  const ops = openings.map((o, i) => (status[i] === Status.Skip || !o ? blank : o));
  const noir = {
    token_a: f(pub.tokenA),
    token_b: f(pub.tokenB),
    filled: pub.filled.map(d),
    fees: pub.fees.map(d),
    num: pub.num.map(d),
    den: pub.den.map(d),
    ext_hash: f(pub.extHash),
    orders: pub.orders.map(f),
    outputs: pub.outputs.map(f),
    out_partials: ops.map((o) => f(o.outPartial)),
    sides: ops.map((o) => o.side),
    amounts: ops.map((o) => d(o.amountIn)),
    min_outs: ops.map((o) => d(o.minOut)),
    order_fees: ops.map((o) => d(o.fee)),
    status: status.map(d),
  };
  const toml = [
    "# Generated by @shorproof/sdk buildSettlement. Witness: holds order openings; never commit real ones.",
    ...Object.entries(noir).map(([k, v]) => `${k} = ${tomlValue(v as TomlValue)}`),
  ].join("\n");
  return { public: pub, inputs: noir as unknown as NoirInputs, proverToml: toml + "\n" };
}

/** The 43 public inputs of circuits/batch, in order. */
export const settlementPublicInputsArray = (p: SettlementPublic): bigint[] => [
  p.tokenA,
  p.tokenB,
  ...p.filled,
  ...p.fees,
  ...p.num,
  ...p.den,
  p.extHash,
  ...p.orders,
  ...p.outputs,
];

/**
 * A cancel: an unpriced settlement that refunds one's own order (x + fee, nothing charged), at
 * any time. `orders` is the Pool's view of the batch, as `batchOrdersView` reads it.
 */
export function buildCancel(req: {
  opening: OrderOpening;
  slot: number;
  orders: bigint[];
  tokenA: bigint;
  tokenB: bigint;
  ext: { chainId: bigint; pool: Hex; relayer: Hex; deadline: bigint };
}) {
  if (!Number.isInteger(req.slot) || req.slot < 0 || req.slot >= BATCH_SLOTS) throw new Error("bad slot");
  const status = Array<Status>(BATCH_SLOTS).fill(Status.Skip);
  status[req.slot] = Status.Refund;
  const openings = Array<OrderOpening | null>(BATCH_SLOTS).fill(null);
  openings[req.slot] = req.opening;
  return buildSettlement({
    tokenA: req.tokenA,
    tokenB: req.tokenB,
    orders: req.orders,
    openings,
    status,
    filled: [0n, 0n],
    fees: [0n, 0n],
    ratios: NO_PRICE,
    ext: req.ext,
  });
}

/** What the Pool passes the batch circuit per slot: the order if still open, else 0. */
export const batchOrdersView = (open: number, orders: readonly bigint[]): bigint[] =>
  Array.from({ length: BATCH_SLOTS }, (_, i) => ((open >> i) & 1 ? (orders[i] ?? 0n) : 0n));

/** Batch window of a unix time. */
export const batchWindowOf = (unixSeconds: bigint): bigint => unixSeconds / BATCH_WINDOW_SECONDS;

// ------------------------------------------------------------------ helpers

type TomlValue = string | boolean | TomlValue[];
const tomlValue = (v: TomlValue): string =>
  typeof v === "string" ? `"${v}"` : typeof v === "boolean" ? String(v) : `[${v.map(tomlValue).join(", ")}]`;
