/**
 * Builds a swap witness (circuits/swap) and the public inputs the Pool checks (docs/SWAP.md).
 *
 * ext_hash = uint256(keccak256(abi.encode(chainId, pool, relayer, deadline))) % p
 * Both outputs belong to the spending key with the inputs' policy, and their randomness is
 * fixed: rho_i = P2(T_SWAP_RHO, nk, nf_0, i). So a wallet that knows the inputs can rebuild both
 * notes from the Swapped event alone (see `swapOutputs`); swaps publish no ciphertext.
 */
import { keccak_256 } from "@noble/hashes/sha3.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { FIELD_MODULUS } from "./crypto/poseidon2";
import { bytesToHex, hexToBytes, type Hex, type NoirInputs, type SpendInput } from "./joinsplit";
import {
  MAX_VALUE,
  type Note,
  noteCommitment,
  nullifier,
  partialCommitment,
  type SpendingKeys,
  swapHintMask,
  swapRho,
} from "./notes";
import { type AgentPolicy, epochTicket, paramsHash, policyHash, policySlots, routeField } from "./policy";
import { type MerkleTree, TREE_DEPTH, zeroHashes } from "./tree";

export interface SwapExt {
  chainId: bigint;
  pool: Hex;
  relayer: Hex;
  deadline: bigint;
}

export interface SwapRequest {
  /** The note key: the owner's, or an agent's for policy notes. */
  keys: SpendingKeys;
  tree: MerkleTree;
  assetIn: bigint;
  assetOut: bigint;
  inputs: [SpendInput, SpendInput];
  amountIn: bigint;
  minAmountOut: bigint;
  fee: bigint;
  /** Adapter route bytes (for the v4 adapter: abi-encoded PoolKey). */
  route: Uint8Array;
  epoch: number;
  /** Owner notes: any random field element. Agent notes: an unused index below ticketsPerEpoch. */
  ticketK: bigint;
  /** Required when the input notes carry a policy. */
  agent?: { ownerNpk: bigint; policy: AgentPolicy };
  ext: SwapExt;
}

export interface SwapPublic {
  root: bigint;
  nullifiers: [bigint, bigint];
  changeCommitment: bigint;
  /** change_value + P2(T_SWAP_HINT, nk, nf_0) mod p: lets the key holder open the change. */
  changeHint: bigint;
  outPartial: bigint;
  assetIn: bigint;
  assetOut: bigint;
  amountIn: bigint;
  minAmountOut: bigint;
  fee: bigint;
  route: bigint;
  epoch: number;
  ticket: bigint;
  extHash: bigint;
}

const word = (x: bigint): Uint8Array => hexToBytes(x.toString(16).padStart(64, "0"));

export function swapExtHash(ext: SwapExt): bigint {
  if (ext.deadline < 0n || ext.deadline >= 1n << 64n) throw new Error("deadline must fit in uint64");
  const packed = concatBytes(word(ext.chainId), word(BigInt(ext.pool)), word(BigInt(ext.relayer)), word(ext.deadline));
  return BigInt(bytesToHex(keccak_256(packed))) % FIELD_MODULUS;
}

/** change_hint for a change value. */
export const swapChangeHint = (nk: bigint, nf0: bigint, changeValue: bigint): bigint =>
  (changeValue + swapHintMask(nk, nf0)) % FIELD_MODULUS;

/**
 * The change value from a Swapped event's hint, knowing only nk. Null if the result isn't a u128,
 * which means the swap wasn't made with this nk.
 */
export function recoverChangeValue(nk: bigint, nf0: bigint, changeHint: bigint): bigint | null {
  const v = (((changeHint - swapHintMask(nk, nf0)) % FIELD_MODULUS) + FIELD_MODULUS) % FIELD_MODULUS;
  return v <= MAX_VALUE ? v : null;
}

/** The two notes a swap creates, once `amountOut` is known (from the Swapped event). */
export function swapOutputs(
  keys: Pick<SpendingKeys, "npk" | "nk">,
  nf0: bigint,
  policy: bigint,
  assetIn: bigint,
  changeValue: bigint,
  assetOut: bigint,
  amountOut: bigint,
): { change: Note; out: Note } {
  return {
    change: { npk: keys.npk, asset: assetIn, value: changeValue, rho: swapRho(keys.nk, nf0, 0), policyHash: policy },
    out: { npk: keys.npk, asset: assetOut, value: amountOut, rho: swapRho(keys.nk, nf0, 1), policyHash: policy },
  };
}

export function buildSwap(req: SwapRequest): {
  public: SwapPublic;
  changeValue: bigint;
  inputs: NoirInputs;
  proverToml: string;
} {
  const { keys, tree, assetIn, assetOut, inputs, amountIn, minAmountOut, fee, epoch, ticketK } = req;
  for (const v of [amountIn, minAmountOut, fee]) if (v < 0n || v > MAX_VALUE) throw new Error("amount out of u128");
  if (amountIn === 0n) throw new Error("amount_in must be positive");
  if (assetIn === assetOut) throw new Error("same asset");
  if (!Number.isInteger(epoch) || epoch < 0 || epoch >= 2 ** 32) throw new Error("bad epoch");
  if (ticketK < 0n || ticketK >= FIELD_MODULUS) throw new Error("ticket k must be a field element");

  const notePolicy = inputs[0].note.policyHash;
  let ownerNpk = 0n;
  let slotsOut: [number, number, number] = [0, 0, 0];
  const route = routeField(req.route);
  let pol = policySlots({ assets: [], routes: [], expiryEpoch: 0, ticketsPerEpoch: 0 });
  if (notePolicy !== 0n) {
    if (!req.agent) throw new Error("these notes carry a policy: pass the agent's owner npk and policy");
    if (policyHash(req.agent.ownerNpk, paramsHash(req.agent.policy)) !== notePolicy) throw new Error("policy doesn't match the notes");
    ownerNpk = req.agent.ownerNpk;
    pol = policySlots(req.agent.policy);
    const si = pol.assets.indexOf(assetIn);
    const so = pol.assets.indexOf(assetOut);
    const sr = pol.routes.indexOf(route);
    if (si < 0 || so < 0) throw new Error("asset outside the agent's policy");
    if (sr < 0) throw new Error("route outside the agent's policy");
    if (amountIn > pol.maxIn[si]!) throw new Error("amount over the agent's per-swap cap");
    if (fee > pol.maxFee[si]!) throw new Error("fee over the agent's cap");
    if (epoch > pol.expiryEpoch) throw new Error("agent policy expired");
    if (ticketK >= BigInt(pol.ticketsPerEpoch)) throw new Error("no tickets left this epoch");
    slotsOut = [si, so, sr];
  }

  const zeros = zeroHashes(TREE_DEPTH).slice(0, TREE_DEPTH);
  const nfs: bigint[] = [];
  const paths: bigint[][] = [];
  let totalIn = 0n;
  for (const { note, position } of inputs) {
    if (note.npk !== keys.npk) throw new Error("input note is not owned by this key");
    if (note.asset !== assetIn) throw new Error("input is not asset_in");
    if (note.policyHash !== notePolicy) throw new Error("inputs carry different policies");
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
  const changeValue = totalIn - amountIn - fee;
  if (changeValue < 0n) throw new Error("inputs don't cover amount + fee");

  const { change } = swapOutputs(keys, nfs[0]!, notePolicy, assetIn, changeValue, assetOut, 0n);
  const pub: SwapPublic = {
    root: tree.root(),
    nullifiers: [nfs[0]!, nfs[1]!],
    changeCommitment: noteCommitment(change),
    changeHint: swapChangeHint(keys.nk, nfs[0]!, changeValue),
    outPartial: partialCommitment(keys.npk, swapRho(keys.nk, nfs[0]!, 1), notePolicy),
    assetIn,
    assetOut,
    amountIn,
    minAmountOut,
    fee,
    route,
    epoch,
    ticket: epochTicket(keys.nk, epoch, ticketK),
    extHash: swapExtHash(req.ext),
  };
  if (pub.extHash === 0n) throw new Error("ext_hash is zero; change the deadline");

  const f = (x: bigint) => `0x${x.toString(16)}`;
  const d = (x: bigint | number) => x.toString();
  const noir: NoirInputs = {
    root: f(pub.root),
    nullifiers: pub.nullifiers.map(f),
    change_commitment: f(pub.changeCommitment),
    change_hint: f(pub.changeHint),
    out_partial: f(pub.outPartial),
    asset_in: f(assetIn),
    asset_out: f(assetOut),
    amount_in: d(amountIn),
    min_amount_out: d(minAmountOut),
    fee: d(fee),
    route: f(route),
    epoch: d(epoch),
    ticket: f(pub.ticket),
    ext_hash: f(pub.extHash),
    sk: f(keys.sk),
    in_values: inputs.map((i) => d(i.note.value)),
    in_rhos: inputs.map((i) => f(i.note.rho)),
    in_positions: inputs.map((i) => d(i.position)),
    in_paths: paths.map((p) => p.map(f)),
    note_policy: f(notePolicy),
    change_value: d(changeValue),
    ticket_k: f(ticketK),
    owner_npk: f(ownerNpk),
    policy_slots: slotsOut.map(d),
  };
  // `policy` is a struct: noir_js takes a nested object, Prover.toml a [policy] table.
  const policyInputs = {
    assets: pol.assets.map(f),
    max_in: pol.maxIn.map(d),
    max_fee: pol.maxFee.map(d),
    routes: pol.routes.map(f),
    expiry_epoch: d(pol.expiryEpoch),
    tickets_per_epoch: d(pol.ticketsPerEpoch),
  };
  const tomlValue = (v: string | string[] | string[][]): string =>
    typeof v === "string" ? `"${v}"` : `[${(v as (string | string[])[]).map((x) => tomlValue(x)).join(", ")}]`;
  const toml = [
    "# Generated by @shorproof/sdk buildSwap. Witness: contains secrets; never commit real ones.",
    ...Object.entries(noir).map(([k, v]) => `${k} = ${tomlValue(v)}`),
    "",
    "[policy]",
    ...Object.entries(policyInputs).map(([k, v]) => `${k} = ${tomlValue(v)}`),
  ].join("\n");
  return {
    public: pub,
    changeValue,
    inputs: { ...noir, policy: policyInputs } as unknown as NoirInputs,
    proverToml: toml + "\n",
  };
}

/** The 15 public inputs in circuit order, as the verifier's bytes32[]. */
export const swapPublicInputsArray = (p: SwapPublic): bigint[] => [
  p.root,
  p.nullifiers[0],
  p.nullifiers[1],
  p.changeCommitment,
  p.changeHint,
  p.outPartial,
  p.assetIn,
  p.assetOut,
  p.amountIn,
  p.minAmountOut,
  p.fee,
  p.route,
  BigInt(p.epoch),
  p.ticket,
  p.extHash,
];
