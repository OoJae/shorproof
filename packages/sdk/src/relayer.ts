/**
 * Relayer wire format + client. A relayer submits a joinsplit for you, so your own wallet never
 * appears in the spending transaction. It is paid `fee` (in the note's token) to the `relayer`
 * address that is bound into the proof's ext_hash, so it can't be redirected.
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

export interface RelayerInfo {
  version: string;
  chainId: number;
  pool: Hex;
  relayer: Hex;
  /** Minimum fee per token, raw units as decimal strings. Tokens not listed: `defaultMinFee`. */
  minFees: Record<string, string>;
  defaultMinFee: string;
  minDeadlineSeconds: number;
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

export function minFeeFor(info: RelayerInfo, token: string): bigint {
  return BigInt(info.minFees[token.toLowerCase()] ?? info.defaultMinFee);
}

export async function getRelayerInfo(url: string): Promise<RelayerInfo> {
  const r = await fetch(new URL("/info", url));
  if (!r.ok) throw new Error(`relayer /info: HTTP ${r.status}`);
  return (await r.json()) as RelayerInfo;
}

export async function relay(url: string, t: RelayTransaction): Promise<RelayResult> {
  const r = await fetch(new URL("/relay", url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(encodeRelayTransaction(t)),
  });
  const body = (await r.json().catch(() => ({}))) as RelayResult & { error?: string };
  if (!r.ok) throw new Error(`relayer rejected (HTTP ${r.status}): ${body.error ?? "unknown error"}`);
  return body;
}
