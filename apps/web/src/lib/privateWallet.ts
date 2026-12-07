/**
 * The private side of the app: the account's keys, its view of the pool, and the transactions
 * it builds. Keys live only in this tab's memory while unlocked; at rest they're in the
 * password-encrypted vault (localStorage).
 */
import {
  type Account,
  accountFromEntropy,
  addressOf,
  assetField,
  buildJoinsplit,
  bytesToHex,
  type ChainCursor,
  completeCommitment,
  decodeAddress,
  encodeAddress,
  getRelayerInfo,
  type Hex,
  isVault,
  minFeeFor,
  type Note,
  NoteScanner,
  noteCommitment,
  openVault,
  type OwnedNote,
  partialCommitment,
  poolAbi,
  publicInputsArray,
  randomField,
  relay,
  type RelayerInfo,
  type RelayTransaction,
  RpcBehindError,
  sealOpening,
  sealVault,
  syncFromChain,
  type Vault,
} from "@shorproof/sdk";
import { type Address, erc20Abi, getAddress, isAddress, zeroAddress } from "viem";
import { prover } from "../prover/client";
import { DEPLOYMENT, KEY_SCOPE, publicClient, RELAYER_URL } from "./config";
import type { Connected } from "./evm";

// ------------------------------------------------------------------ vault storage

const VAULT_KEY = "shorproof:vault:v1";

export function loadVault(): Vault | null {
  try {
    const v = JSON.parse(localStorage.getItem(VAULT_KEY) ?? "null");
    return isVault(v) ? v : null;
  } catch {
    return null;
  }
}

export async function createVault(entropy: Uint8Array, password: string): Promise<void> {
  const v = await sealVault(entropy, password);
  localStorage.setItem(VAULT_KEY, JSON.stringify(v));
}

export const forgetVault = () => localStorage.removeItem(VAULT_KEY);

export async function unlock(password: string): Promise<Account> {
  const v = loadVault();
  if (!v) throw new Error("no account on this device");
  const entropy = await openVault(v, password);
  try {
    return accountFromEntropy(entropy, KEY_SCOPE);
  } finally {
    entropy.fill(0);
  }
}

// ------------------------------------------------------------------ session

export interface Balance {
  asset: Address;
  total: bigint;
  notes: OwnedNote[];
}

export interface SyncState {
  syncedBlock: bigint;
  leafCount: number;
  balances: Balance[];
}

export class PrivateWallet {
  readonly address: string;
  private scanner: NoteScanner;
  private spent = new Set<bigint>();
  private cursor: ChainCursor | null = null;
  private syncing: Promise<SyncState> | null = null;

  constructor(readonly account: Account) {
    this.address = encodeAddress(addressOf(account), KEY_SCOPE);
    this.scanner = this.freshScanner();
  }

  private freshScanner() {
    const { npk, nk } = this.account.spend;
    return new NoteScanner({ npk, nk, kemSecretKey: this.account.kem.secretKey });
  }

  /** Pull new pool events. Concurrent calls share one sync. */
  sync(minBlock?: bigint): Promise<SyncState> {
    if (!this.syncing) {
      this.syncing = this.syncOnce(minBlock).finally(() => {
        this.syncing = null;
      });
    }
    return this.syncing;
  }

  private async syncOnce(minBlock?: bigint): Promise<SyncState> {
    for (let attempt = 1; ; attempt++) {
      try {
        this.cursor = await syncFromChain(
          publicClient,
          DEPLOYMENT.pool,
          this.cursor ?? { deployBlock: DEPLOYMENT.deployBlock },
          this.scanner,
          this.spent,
          { minBlock },
        );
        return this.state();
      } catch (e) {
        // Public RPCs are load-balanced and can lag a block or two: wait and retry.
        // Anything else (e.g. a root mismatch) means our view may be corrupt: start over.
        if (!(e instanceof RpcBehindError)) {
          this.scanner = this.freshScanner();
          this.spent = new Set();
          this.cursor = null;
        }
        if (attempt >= 5) throw e;
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }

  state(): SyncState {
    const by = new Map<string, Balance>();
    for (const a of DEPLOYMENT.assets) by.set(a.address.toLowerCase(), { asset: a.address, total: 0n, notes: [] });
    for (const o of this.scanner.unspent(this.spent)) {
      const key = `0x${o.note.asset.toString(16).padStart(40, "0")}`;
      const b = by.get(key);
      if (!b) continue; // an asset this app doesn't list
      b.total += o.note.value;
      b.notes.push(o);
    }
    return {
      syncedBlock: this.cursor?.syncedBlock ?? 0n,
      leafCount: this.scanner.tree.size,
      balances: [...by.values()],
    };
  }

  // ---------------------------------------------------------------- shield (public deposit)

  /** Approve (if needed) and shield from the connected wallet. Only a hash of the note's private half is public. */
  async shield(evm: Connected, token: Address, amount: bigint, onStep: (s: string) => void): Promise<Hex> {
    const owner = evm.address;
    const allowance = await publicClient.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, DEPLOYMENT.pool] });
    if (allowance < amount) {
      onStep("Approve the exact amount in your wallet…");
      const h = await evm.client.writeContract({
        account: owner,
        chain: evm.client.chain,
        address: token,
        abi: erc20Abi,
        functionName: "approve",
        args: [DEPLOYMENT.pool, amount],
      });
      onStep("Waiting for the approval to confirm…");
      const r = await publicClient.waitForTransactionReceipt({ hash: h });
      if (r.status !== "success") throw new Error("approval reverted");
    }
    const rho = randomField();
    const { npk } = this.account.spend;
    const partial = partialCommitment(npk, rho, 0n);
    const note: Note = { npk, asset: assetField(token), value: amount, rho, policyHash: 0n };
    const cm = completeCommitment(partial, note.asset, amount);
    const sealed = sealOpening(this.account.kem.publicKey, note, cm);
    onStep("Confirm the deposit in your wallet…");
    const hash = await evm.client.writeContract({
      account: owner,
      chain: evm.client.chain,
      address: DEPLOYMENT.pool,
      abi: poolAbi,
      functionName: "shield",
      args: [token, amount, partial, bytesToHex(sealed)],
    });
    onStep("Waiting for the deposit to confirm…");
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error("shield reverted");
    onStep("Finding your new note…");
    await this.sync(r.blockNumber);
    return hash;
  }

  // ---------------------------------------------------------------- private spends

  /**
   * Pick at most two notes of `asset` that cover `need` (the circuit spends 2 inputs).
   * Prefers a single note; otherwise the two largest.
   */
  selectNotes(asset: Address, need: bigint): OwnedNote[] {
    const notes = this.state()
      .balances.find((b) => b.asset.toLowerCase() === asset.toLowerCase())
      ?.notes.slice()
      .sort((a, b) => (a.note.value === b.note.value ? 0 : a.note.value < b.note.value ? -1 : 1));
    if (!notes?.length) throw new Error("no private balance in this asset");
    const single = notes.find((n) => n.note.value >= need);
    if (single) return [single];
    const top = notes.slice(-2);
    if (top.length === 2 && top[0]!.note.value + top[1]!.note.value >= need) return top;
    const total = notes.reduce((s, n) => s + n.note.value, 0n);
    if (total >= need) throw new NeedsMergeError(notes.length);
    throw new Error("amount is more than your private balance");
  }

  /** Merge the two smallest notes of an asset into one, so larger spends fit in a single proof. */
  async merge(asset: Address, via: SubmitVia, onStep: (s: string) => void): Promise<Hex> {
    const notes = this.state()
      .balances.find((b) => b.asset.toLowerCase() === asset.toLowerCase())
      ?.notes.slice()
      .sort((a, b) => (a.note.value < b.note.value ? -1 : 1));
    if (!notes || notes.length < 2) throw new Error("nothing to merge");
    return this.spend({ kind: "merge", asset, amount: 0n, via, inputs: notes.slice(0, 2) }, onStep);
  }

  async relayerInfo(): Promise<RelayerInfo | null> {
    if (!RELAYER_URL) return null;
    const info = await getRelayerInfo(RELAYER_URL);
    if (info.chainId !== DEPLOYMENT.chainId || info.pool.toLowerCase() !== DEPLOYMENT.pool.toLowerCase()) {
      throw new Error("the relayer serves a different pool");
    }
    return info;
  }

  async spend(req: SpendRequest, onStep: (s: string) => void): Promise<Hex> {
    const { spend: keys, kem } = this.account;
    const asset = assetField(req.asset);
    onStep("Syncing the pool…");
    await this.sync();

    // Who submits, and the fee that's bound into the proof.
    let relayer: Address = zeroAddress;
    let fee = 0n;
    let info: RelayerInfo | null = null;
    if (req.via.kind === "relayer") {
      onStep("Checking the relayer…");
      info = await this.relayerInfo();
      if (!info) throw new Error("no relayer configured");
      relayer = getAddress(info.relayer);
      fee = minFeeFor(info, req.asset);
    }

    // Outputs: what's sent (to someone, or out of the pool) and the change back to you.
    let recipientEvm: Address = zeroAddress;
    let publicOut = 0n;
    let toThem: Note | null = null;
    let theirKem: Uint8Array | null = null;
    if (req.kind === "withdraw") {
      if (!isAddress(req.to)) throw new Error("enter a valid 0x address to withdraw to");
      recipientEvm = getAddress(req.to);
      publicOut = req.amount;
    } else if (req.kind === "send") {
      const them = decodeAddress(req.to, KEY_SCOPE);
      toThem = { npk: them.npk, asset, value: req.amount, rho: randomField(), policyHash: 0n };
      theirKem = them.kemPublicKey;
    }

    const inputs = req.inputs ?? this.selectNotes(req.asset, req.amount + fee);
    const totalIn = inputs.reduce((s, n) => s + n.note.value, 0n);
    const sent = toThem ? toThem.value : 0n;
    if (totalIn < sent + publicOut + fee) throw new Error("selected notes don't cover the amount and fee");
    const change: Note = { npk: keys.npk, asset, value: totalIn - sent - publicOut - fee, rho: randomField(), policyHash: 0n };
    const blank = (): Note => ({ npk: keys.npk, asset, value: 0n, rho: randomField(), policyHash: 0n });
    const outputs: [Note, Note] = toThem ? [toThem, change] : [change, blank()];
    // Every output gets a ciphertext of the same size (zero-value ones included), so outputs look alike.
    const cts: [Uint8Array, Uint8Array] = [
      sealOpening(toThem ? theirKem! : kem.publicKey, outputs[0], noteCommitment(outputs[0])),
      sealOpening(kem.publicKey, outputs[1], noteCommitment(outputs[1])),
    ];
    const spendInputs: [{ note: Note; position: number }, { note: Note; position: number }] = [
      { note: inputs[0]!.note, position: inputs[0]!.position },
      inputs[1] ? { note: inputs[1].note, position: inputs[1].position } : { note: blank(), position: 0 },
    ];
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 30 * 60);

    const built = buildJoinsplit({
      keys,
      tree: this.scanner.tree,
      asset,
      inputs: spendInputs,
      outputs,
      publicOut,
      fee,
      ext: {
        chainId: BigInt(DEPLOYMENT.chainId),
        pool: DEPLOYMENT.pool,
        recipient: recipientEvm,
        relayer,
        deadline,
        encryptedOutputs: cts,
      },
    });

    onStep("Proving in your browser…");
    const proof = await prover.prove(built.inputs);
    const expected = publicInputsArray(built.public);
    if (proof.publicInputs.length !== expected.length || proof.publicInputs.some((x, i) => x !== expected[i])) {
      throw new Error("the proof's public inputs don't match the transaction");
    }
    onStep(`Proved in ${(proof.proveMs / 1000).toFixed(2)} s on ${proof.threads} thread${proof.threads === 1 ? "" : "s"}.`);

    const tx: RelayTransaction = {
      proof: bytesToHex(proof.proof),
      root: built.public.root,
      nullifiers: built.public.nullifiers,
      commitments: built.public.commitments,
      token: req.asset,
      publicOut,
      fee,
      recipient: recipientEvm,
      relayer,
      deadline,
      encryptedOutputs: [bytesToHex(cts[0]), bytesToHex(cts[1])],
    };

    let hash: Hex;
    if (req.via.kind === "relayer") {
      onStep("Sending through the relayer…");
      hash = (await relay(RELAYER_URL!, tx)).txHash;
    } else {
      onStep("Confirm in your wallet. Note: this links your wallet to this spend…");
      const evm = req.via.evm;
      hash = await evm.client.writeContract({
        account: evm.address,
        chain: evm.client.chain,
        address: DEPLOYMENT.pool,
        abi: poolAbi,
        functionName: "transact",
        args: [
          {
            ...tx,
            nullifiers: [...tx.nullifiers],
            commitments: [...tx.commitments],
            encryptedOutputs: [...tx.encryptedOutputs],
          },
        ],
      });
    }
    onStep("Waiting for confirmation…");
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`transaction reverted: ${hash}`);
    await this.sync(r.blockNumber);
    return hash;
  }
}

export type SubmitVia = { kind: "relayer" } | { kind: "wallet"; evm: Connected };

export type SpendRequest = {
  asset: Address;
  amount: bigint;
  via: SubmitVia;
  inputs?: OwnedNote[];
} & ({ kind: "withdraw"; to: string } | { kind: "send"; to: string } | { kind: "merge" });

export class NeedsMergeError extends Error {
  constructor(readonly noteCount: number) {
    super(`your balance is split across ${noteCount} notes and a spend can use two; merge notes first`);
  }
}
