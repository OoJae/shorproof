/**
 * Relayer wire format + client. A relayer submits a joinsplit (POST /relay) or a swap
 * (POST /swap, Pool v2) for you, so your own wallet never appears in the spending transaction.
 * It is paid `fee` (in the note's token) to the `relayer` address that is bound into the proof's
 * ext_hash, so it can't be redirected.
 *
 * A relayer may serve several pools (`RelayerInfo.pools`). Requests name theirs with `pool`;
 * without it the relayer uses its default (`RelayerInfo.pool`).
 *
 * A relayer sees a swap before it lands, so it could trade ahead of it. `minAmountOut` (bound
 * into the proof) caps what that can cost you: set it from a fresh quote with tight slippage.
 *
 * Batch orders (Pool v3, docs/BATCH.md): POST /order places an order and hands the relayer's solver
 * its opening, sealed to `RelayerInfo.solver.kemPublicKey` (X-Wing). The relayer refuses any body
 * carrying a plaintext opening. POST /cancel submits an unpriced settlement the owner proved.
 */
import type { Hex } from "./joinsplit";

export interface RelayTransaction {
  proof: Hex;
  root: bigint;
  nullifiers: readonly [bigint, bigint];
  commitments: readonly [bigint, bigint];
  token: Hex;
  publicOut: bigint;
  fee: bigint;
  recipient: Hex;
  relayer: Hex;
  deadline: bigint;
  encryptedOutputs: readonly [Hex, Hex];
}

/** Pool.SwapTx (Pool v2). */
export interface SwapRelayTransaction {
  proof: Hex;
  root: bigint;
  nullifiers: readonly [bigint, bigint];
  changeCommitment: bigint;
  changeHint: bigint;
  outPartial: bigint;
  tokenIn: Hex;
  tokenOut: Hex;
  amountIn: bigint;
  minAmountOut: bigint;
  fee: bigint;
  route: Hex;
  epoch: number;
  ticket: bigint;
  relayer: Hex;
  deadline: bigint;
}

/** BatchPool.OrderTx (Pool v3). */
export interface OrderRelayTransaction {
  proof: Hex;
  root: bigint;
  nullifiers: readonly [bigint, bigint];
  changeCommitment: bigint;
  changeHint: bigint;
  orderCommitment: bigint;
  orderHint: bigint;
  tokenA: Hex;
  tokenB: Hex;
  route: Hex;
  epoch: number;
  ticket: bigint;
  deadline: bigint;
}

/** BatchPool.BatchTx (Pool v3): a priced settlement, or an unpriced one (a cancel). */
export interface BatchRelayTransaction {
  proof: Hex;
  tokenA: Hex;
  tokenB: Hex;
  route: Hex;
  window: bigint;
  filled: readonly [bigint, bigint];
  fees: readonly [bigint, bigint];
  sellA: boolean;
  delta: bigint;
  ammOut: bigint;
  outputs: readonly bigint[];
  relayer: Hex;
  deadline: bigint;
}

/** What /order returns: the transaction, and where the order landed. */
export interface OrderRelayResult extends RelayResult {
  batchKey?: Hex;
  slot?: number;
  window?: string;
}

export interface RelayerInfo {
  version: string;
  chainId: number;
  /** The default pool (requests without `pool`). */
  pool: Hex;
  /** Every pool this relayer serves (absent on relayers older than 0.2.0: just `pool`). */
  pools?: Hex[];
  relayer: Hex;
  /** Minimum fee per token, raw units as decimal strings. Tokens not listed: `defaultMinFee`. */
  minFees: Record<string, string>;
  defaultMinFee: string;
  minDeadlineSeconds: number;
  /** Present when this relayer runs a batch solver (Pool v3). */
  solver?: {
    /** X-Wing public key that order openings are sealed to. */
    kemPublicKey: Hex;
    /** Batch pools it settles. */
    pools: Hex[];
  };
}

export interface RelayResult {
  txHash: Hex;
  status: "success" | "reverted" | "pending";
  gasUsed?: string;
  blockNumber?: string;
}

export const RELAY_LIMITS = {
  maxBodyBytes: 64 * 1024,
  maxProofBytes: 16 * 1024,
  maxCiphertextBytes: 4 * 1024,
  maxRouteBytes: 1024,
  maxSealedOpeningBytes: 2048,
} as const;

const HEX = /^0x[0-9a-fA-F]*$/;
const ADDR = /^0x[0-9a-fA-F]{40}$/;

function bytesHex(v: unknown, what: string, max: number): Hex {
  if (typeof v !== "string" || !HEX.test(v) || v.length % 2) throw new RelayError(400, `${what}: expected 0x-hex bytes`);
  if ((v.length - 2) / 2 > max) throw new RelayError(413, `${what}: larger than ${max} bytes`);
  return v as Hex;
}

function uint(v: unknown, what: string, bits: number): bigint {
  if (typeof v !== "string" || !/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(v)) throw new RelayError(400, `${what}: expected a uint string`);
  const x = BigInt(v);
  if (x >= 1n << BigInt(bits)) throw new RelayError(400, `${what}: exceeds uint${bits}`);
  return x;
}

function address(v: unknown, what: string): Hex {
  if (typeof v !== "string" || !ADDR.test(v)) throw new RelayError(400, `${what}: expected an address`);
  return v.toLowerCase() as Hex;
}

function pair<T>(v: unknown, what: string, f: (x: unknown, w: string) => T): readonly [T, T] {
  if (!Array.isArray(v) || v.length !== 2) throw new RelayError(400, `${what}: expected 2 items`);
  return [f(v[0], `${what}[0]`), f(v[1], `${what}[1]`)];
}

export class RelayError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Strict parse of an untrusted relay request body. */
export function parseRelayTransaction(body: unknown): RelayTransaction {
  if (typeof body !== "object" || body === null) throw new RelayError(400, "body must be a JSON object");
  const b = body as Record<string, unknown>;
  return {
    proof: bytesHex(b.proof, "proof", RELAY_LIMITS.maxProofBytes),
    root: uint(b.root, "root", 256),
    nullifiers: pair(b.nullifiers, "nullifiers", (x, w) => uint(x, w, 256)),
    commitments: pair(b.commitments, "commitments", (x, w) => uint(x, w, 256)),
    token: address(b.token, "token"),
    publicOut: uint(b.publicOut, "publicOut", 128),
    fee: uint(b.fee, "fee", 128),
    recipient: address(b.recipient, "recipient"),
    relayer: address(b.relayer, "relayer"),
    deadline: uint(b.deadline, "deadline", 64),
    encryptedOutputs: pair(b.encryptedOutputs, "encryptedOutputs", (x, w) => bytesHex(x, w, RELAY_LIMITS.maxCiphertextBytes)),
  };
}

/** Strict parse of an untrusted swap request body (POST /swap). */
export function parseSwapRelayTransaction(body: unknown): SwapRelayTransaction {
  if (typeof body !== "object" || body === null) throw new RelayError(400, "body must be a JSON object");
  const b = body as Record<string, unknown>;
  return {
    proof: bytesHex(b.proof, "proof", RELAY_LIMITS.maxProofBytes),
    root: uint(b.root, "root", 256),
    nullifiers: pair(b.nullifiers, "nullifiers", (x, w) => uint(x, w, 256)),
    changeCommitment: uint(b.changeCommitment, "changeCommitment", 256),
    changeHint: uint(b.changeHint, "changeHint", 256),
    outPartial: uint(b.outPartial, "outPartial", 256),
    tokenIn: address(b.tokenIn, "tokenIn"),
    tokenOut: address(b.tokenOut, "tokenOut"),
    amountIn: uint(b.amountIn, "amountIn", 128),
    minAmountOut: uint(b.minAmountOut, "minAmountOut", 128),
    fee: uint(b.fee, "fee", 128),
    route: bytesHex(b.route, "route", RELAY_LIMITS.maxRouteBytes),
    epoch: Number(uint(b.epoch, "epoch", 32)),
    ticket: uint(b.ticket, "ticket", 256),
    relayer: address(b.relayer, "relayer"),
    deadline: uint(b.deadline, "deadline", 64),
  };
}

/**
 * The only keys an /order body may have. Anything else (an `opening`, `side`, `amountIn`, …) is
 * refused, so an opening can't reach the relayer in plaintext by mistake.
 */
const ORDER_BODY_KEYS = new Set([
  "proof",
  "root",
  "nullifiers",
  "changeCommitment",
  "changeHint",
  "orderCommitment",
  "orderHint",
  "tokenA",
  "tokenB",
  "route",
  "epoch",
  "ticket",
  "deadline",
  "sealedOpening",
  "pool",
]);

/** Strict parse of an untrusted /order body: the order and its sealed opening. */
export function parseOrderRelayRequest(body: unknown): { tx: OrderRelayTransaction; sealedOpening: Hex } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new RelayError(400, "body must be a JSON object");
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) {
    if (!ORDER_BODY_KEYS.has(k)) throw new RelayError(400, `unexpected field "${k.slice(0, 32)}" (send the opening sealed, nothing else)`);
  }
  return {
    tx: {
      proof: bytesHex(b.proof, "proof", RELAY_LIMITS.maxProofBytes),
      root: uint(b.root, "root", 256),
      nullifiers: pair(b.nullifiers, "nullifiers", (x, w) => uint(x, w, 256)),
      changeCommitment: uint(b.changeCommitment, "changeCommitment", 256),
      changeHint: uint(b.changeHint, "changeHint", 256),
      orderCommitment: uint(b.orderCommitment, "orderCommitment", 256),
      orderHint: uint(b.orderHint, "orderHint", 256),
      tokenA: address(b.tokenA, "tokenA"),
      tokenB: address(b.tokenB, "tokenB"),
      route: bytesHex(b.route, "route", RELAY_LIMITS.maxRouteBytes),
      epoch: Number(uint(b.epoch, "epoch", 32)),
      ticket: uint(b.ticket, "ticket", 256),
      deadline: uint(b.deadline, "deadline", 64),
    },
    sealedOpening: bytesHex(b.sealedOpening, "sealedOpening", RELAY_LIMITS.maxSealedOpeningBytes),
  };
}

/** Strict parse of an untrusted /cancel body (a BatchTx). */
export function parseBatchRelayTransaction(body: unknown): BatchRelayTransaction {
  if (typeof body !== "object" || body === null) throw new RelayError(400, "body must be a JSON object");
  const b = body as Record<string, unknown>;
  if (!Array.isArray(b.outputs) || b.outputs.length !== 16) throw new RelayError(400, "outputs: expected 16 items");
  if (typeof b.sellA !== "boolean") throw new RelayError(400, "sellA: expected a boolean");
  return {
    proof: bytesHex(b.proof, "proof", RELAY_LIMITS.maxProofBytes),
    tokenA: address(b.tokenA, "tokenA"),
    tokenB: address(b.tokenB, "tokenB"),
    route: bytesHex(b.route, "route", RELAY_LIMITS.maxRouteBytes),
    window: uint(b.window, "window", 64),
    filled: pair(b.filled, "filled", (x, w) => uint(x, w, 128)),
    fees: pair(b.fees, "fees", (x, w) => uint(x, w, 128)),
    sellA: b.sellA,
    delta: uint(b.delta, "delta", 128),
    ammOut: uint(b.ammOut, "ammOut", 128),
    outputs: b.outputs.map((x, i) => uint(x, `outputs[${i}]`, 256)),
    relayer: address(b.relayer, "relayer"),
    deadline: uint(b.deadline, "deadline", 64),
  };
}

/** The optional `pool` of a request body, lowercased; undefined if absent. */
export function parseRequestPool(body: unknown): Hex | undefined {
  const v = (body as Record<string, unknown> | null)?.pool;
  return v === undefined ? undefined : address(v, "pool");
}

/** JSON-safe encoding (bigints as decimal strings) for POST /relay. */
export function encodeRelayTransaction(t: RelayTransaction): Record<string, unknown> {
  return {
    ...t,
    root: t.root.toString(),
    nullifiers: t.nullifiers.map(String),
    commitments: t.commitments.map(String),
    publicOut: t.publicOut.toString(),
    fee: t.fee.toString(),
    deadline: t.deadline.toString(),
  };
}

/** JSON-safe encoding for POST /swap. */
export function encodeSwapRelayTransaction(t: SwapRelayTransaction): Record<string, unknown> {
  return {
    ...t,
    root: t.root.toString(),
    nullifiers: t.nullifiers.map(String),
    changeCommitment: t.changeCommitment.toString(),
    changeHint: t.changeHint.toString(),
    outPartial: t.outPartial.toString(),
    amountIn: t.amountIn.toString(),
    minAmountOut: t.minAmountOut.toString(),
    fee: t.fee.toString(),
    epoch: t.epoch.toString(),
    ticket: t.ticket.toString(),
    deadline: t.deadline.toString(),
  };
}

/** JSON-safe encoding for POST /order (the opening goes in `sealedOpening` only). */
export function encodeOrderRelayRequest(t: OrderRelayTransaction, sealedOpening: Hex): Record<string, unknown> {
  return {
    ...t,
    root: t.root.toString(),
    nullifiers: t.nullifiers.map(String),
    changeCommitment: t.changeCommitment.toString(),
    changeHint: t.changeHint.toString(),
    orderCommitment: t.orderCommitment.toString(),
    orderHint: t.orderHint.toString(),
    epoch: t.epoch.toString(),
    ticket: t.ticket.toString(),
    deadline: t.deadline.toString(),
    sealedOpening,
  };
}

/** JSON-safe encoding for POST /cancel. */
export function encodeBatchRelayTransaction(t: BatchRelayTransaction): Record<string, unknown> {
  return {
    ...t,
    window: t.window.toString(),
    filled: t.filled.map(String),
    fees: t.fees.map(String),
    delta: t.delta.toString(),
    ammOut: t.ammOut.toString(),
    outputs: t.outputs.map(String),
    deadline: t.deadline.toString(),
  };
}

export function minFeeFor(info: RelayerInfo, token: string): bigint {
  return BigInt(info.minFees[token.toLowerCase()] ?? info.defaultMinFee);
}

export async function getRelayerInfo(url: string): Promise<RelayerInfo> {
  const r = await fetch(new URL("/info", url));
  if (!r.ok) throw new Error(`relayer /info: HTTP ${r.status}`);
  return (await r.json()) as RelayerInfo;
}

async function post<R = RelayResult>(url: string, path: string, payload: Record<string, unknown>): Promise<R> {
  const r = await fetch(new URL(path, url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await r.json().catch(() => ({}))) as R & { error?: string };
  if (!r.ok) throw new Error(`relayer rejected (HTTP ${r.status}): ${body.error ?? "unknown error"}`);
  return body;
}

/** Submit a joinsplit. `pool` picks one of the relayer's pools (default: its default pool). */
export const relay = (url: string, t: RelayTransaction, pool?: Hex): Promise<RelayResult> =>
  post(url, "/relay", { ...encodeRelayTransaction(t), ...(pool ? { pool } : {}) });

/** Submit a swap (Pool v2). */
export const relaySwap = (url: string, t: SwapRelayTransaction, pool?: Hex): Promise<RelayResult> =>
  post(url, "/swap", { ...encodeSwapRelayTransaction(t), ...(pool ? { pool } : {}) });

/** Place a batch order (Pool v3) with its opening sealed to the relayer's solver. */
export const relayOrder = (url: string, t: OrderRelayTransaction, sealedOpening: Hex, pool?: Hex): Promise<OrderRelayResult> =>
  post<OrderRelayResult>(url, "/order", { ...encodeOrderRelayRequest(t, sealedOpening), ...(pool ? { pool } : {}) });

/** Submit a cancel (an unpriced settlement the owner proved). */
export const relayCancel = (url: string, t: BatchRelayTransaction, pool?: Hex): Promise<RelayResult> =>
  post(url, "/cancel", { ...encodeBatchRelayTransaction(t), ...(pool ? { pool } : {}) });
