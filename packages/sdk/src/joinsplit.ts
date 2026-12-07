/**
 * Builds a joinsplit witness (2 in / 2 out, one asset) and the public inputs the Pool checks.
 *
 * ext_hash binds a proof to exactly one execution context. The Pool recomputes it as
 *   uint256(keccak256(abi.encode(chainId, pool, recipient, relayer, deadline, ctHash))) % p
 *   ctHash = keccak256(abi.encodePacked(keccak256(ct0), keccak256(ct1)))
 * so a relayer or front-runner cannot redirect the unshield, the fee, or swap ciphertexts.
 */
import { keccak_256 } from "@noble/hashes/sha3.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { FIELD_MODULUS } from "./crypto/poseidon2";
import { deriveKeys, MAX_VALUE, type Note, noteCommitment, nullifier, type SpendingKeys } from "./notes";
import { policyHash } from "./policy";
import { type MerkleTree, TREE_DEPTH, zeroHashes } from "./tree";

export type Hex = `0x${string}`;

export interface ExtContext {
  chainId: bigint;
  pool: Hex;
  recipient: Hex;
  relayer: Hex;
  deadline: bigint; // uint64 unix seconds
  encryptedOutputs: [Uint8Array, Uint8Array];
}

export interface SpendInput {
  note: Note; // value 0 = padding (membership skipped in-circuit, nullifier still real)
  position: number;
}

export interface JoinsplitRequest {
  keys: SpendingKeys;
  tree: MerkleTree;
  asset: bigint;
  inputs: [SpendInput, SpendInput];
  outputs: [Note, Note];
  publicOut: bigint;
  fee: bigint;
  ext: ExtContext;
  /** Spending agent notes (the owner's revoke path): the owner's spend key and the policy params hash. */
  owner?: { ownerSk: bigint; paramsHash: bigint };
}

export interface JoinsplitPublic {
  root: bigint;
  nullifiers: [bigint, bigint];
  commitments: [bigint, bigint];
  asset: bigint;
  publicOut: bigint;
  fee: bigint;
  extHash: bigint;
}

const word = (x: bigint): Uint8Array => {
  if (x < 0n || x >= 1n << 256n) throw new Error("word out of range");
  return hexToBytes(x.toString(16).padStart(64, "0"));
};

export function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (h.length % 2 || /[^0-9a-fA-F]/.test(h)) throw new Error("bad hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  return out;
}

export const bytesToHex = (b: Uint8Array): Hex =>
  `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;

export const ciphertextHash = (cts: [Uint8Array, Uint8Array]): Uint8Array =>
  keccak_256(concatBytes(keccak_256(cts[0]), keccak_256(cts[1])));

export function extHash(ctx: ExtContext): bigint {
  if (ctx.deadline < 0n || ctx.deadline >= 1n << 64n) throw new Error("deadline must fit in uint64");
  const packed = concatBytes(
    word(ctx.chainId),
    word(BigInt(ctx.pool)),
    word(BigInt(ctx.recipient)),
    word(BigInt(ctx.relayer)),
    word(ctx.deadline),
    ciphertextHash(ctx.encryptedOutputs),
  );
  return BigInt(bytesToHex(keccak_256(packed))) % FIELD_MODULUS;
}

/** The circuit's input map (names as in circuits/joinsplit/src/main.nr), as noir_js `execute` takes it. */
export type NoirInputs = Record<string, string | string[] | string[][]>;

export function buildJoinsplit(req: JoinsplitRequest): {
  public: JoinsplitPublic;
  inputs: NoirInputs;
  proverToml: string;
} {
  const { keys, tree, asset, inputs, outputs, publicOut, fee } = req;
  if (publicOut < 0n || publicOut > MAX_VALUE || fee < 0n || fee > MAX_VALUE) throw new Error("amount out of u128");

  const root = tree.root();
  const zeros = zeroHashes(TREE_DEPTH).slice(0, TREE_DEPTH);
  const inPolicy = inputs[0].note.policyHash;
  if (inPolicy !== 0n) {
    if (!req.owner) throw new Error("these are agent notes: only the owner can spend them here (pass owner)");
    if (policyHash(deriveKeys(req.owner.ownerSk).npk, req.owner.paramsHash) !== inPolicy) throw new Error("owner key doesn't match the notes' policy");
  }
  const nfs: bigint[] = [];
  const paths: bigint[][] = [];
  let totalIn = 0n;
  for (const { note, position } of inputs) {
    if (note.npk !== keys.npk) throw new Error("input note is not owned by these keys");
    if (note.policyHash !== inPolicy) throw new Error("inputs carry different policies");
    if (note.asset !== asset) throw new Error("mixed assets");
    if (!Number.isInteger(position) || position < 0 || position >= 2 ** TREE_DEPTH) throw new Error("bad position");
    const cm = noteCommitment(note);
    if (note.value !== 0n) {
      if (tree.leaf(position) !== cm) throw new Error(`note not found in tree at position ${position}`);
      paths.push(tree.path(position));
    } else {
      paths.push(zeros);
    }
    nfs.push(nullifier(keys.nk, cm, position));
    totalIn += note.value;
  }
  if (nfs[0] === nfs[1]) throw new Error("duplicate input");

  let totalOut = 0n;
  for (const o of outputs) {
    if (o.asset !== asset) throw new Error("mixed assets");
    totalOut += o.value;
  }
  if (totalIn !== totalOut + publicOut + fee) throw new Error("value not conserved");

  const pub: JoinsplitPublic = {
    root,
    nullifiers: [nfs[0]!, nfs[1]!],
    commitments: [noteCommitment(outputs[0]), noteCommitment(outputs[1])],
    asset,
    publicOut,
    fee,
    extHash: extHash(req.ext),
  };
  if (pub.extHash === 0n) throw new Error("ext_hash is zero; change the deadline");

  const f = (x: bigint) => `0x${x.toString(16)}`;
  const d = (x: bigint | number) => x.toString();
  const noir: NoirInputs = {
    root: f(pub.root),
    nullifiers: pub.nullifiers.map(f),
    out_commitments: pub.commitments.map(f),
    asset: f(asset),
    public_out: d(publicOut),
    fee: d(fee),
    ext_hash: f(pub.extHash),
    sk: f(keys.sk),
    in_values: inputs.map((i) => d(i.note.value)),
    in_rhos: inputs.map((i) => f(i.note.rho)),
    in_positions: inputs.map((i) => d(i.position)),
    in_paths: paths.map((p) => p.map(f)),
    out_npks: outputs.map((o) => f(o.npk)),
    out_values: outputs.map((o) => d(o.value)),
    out_rhos: outputs.map((o) => f(o.rho)),
    out_policies: outputs.map((o) => f(o.policyHash)),
    in_policy: f(inPolicy),
    owner_sk: f(inPolicy === 0n ? 0n : req.owner!.ownerSk),
    params_hash: f(inPolicy === 0n ? 0n : req.owner!.paramsHash),
  };
  const tomlValue = (v: NoirInputs[string]): string =>
    typeof v === "string" ? `"${v}"` : `[${(v as (string | string[])[]).map((x) => tomlValue(x)).join(", ")}]`;
  const toml = [
    "# Generated by @shorproof/sdk buildJoinsplit. Witness: contains secrets; never commit real ones.",
    ...Object.entries(noir).map(([k, v]) => `${k} = ${tomlValue(v)}`),
  ].join("\n");
  return { public: pub, inputs: noir, proverToml: toml + "\n" };
}

/** The 9 public inputs in circuit order, as the verifier's bytes32[]. */
export const publicInputsArray = (p: JoinsplitPublic): bigint[] => [
  p.root,
  p.nullifiers[0],
  p.nullifiers[1],
  p.commitments[0],
  p.commitments[1],
  p.asset,
  p.publicOut,
  p.fee,
  p.extHash,
];
