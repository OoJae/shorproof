/**
 * Dev only: prepare an anvil FORK of Robinhood Chain testnet for trying the wallet's swaps.
 *
 *   anvil --fork-url https://rpc.testnet.chain.robinhood.com --code-size-limit 98304 --port 8545
 *   npx tsx apps/web/scripts/fork-setup.ts [tshor1… address] [amount, default 0.2] [symbol, default AMD]
 *
 * 1. Opens Pool v2's swap routes by writing the allowlist straight into the fork's storage
 *    (Pool slot 1068), so there's no 2-day timelock to wait out.
 * 2. With an address: shields test tokens to it from the testnet deployer, impersonated on the
 *    fork (anvil_impersonateAccount). No private key is read or needed.
 *
 * Refuses to run against anything that isn't anvil.
 */
import { POOL_V2_TESTNET, robinhoodTestnet } from "@shorproof/chain";
import {
  assetField,
  bytesToHex,
  completeCommitment,
  decodeAddress,
  partialCommitment,
  poolAbi,
  randomField,
  sealOpening,
  type Note,
} from "@shorproof/sdk";
import { createPublicClient, createWalletClient, encodeAbiParameters, erc20Abi, http, keccak256, parseUnits, type Hex } from "viem";

const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8545";
const POOL = POOL_V2_TESTNET.pool;
const ROUTE_SLOT = 1068n;
/** The testnet deployer (docs/TESTNET.md): it holds the faucet tokens that seeded the v4 pools. */
const DEPLOYER = "0x1fdA0DfaAA7a992e10df5cAd7dDB876d58249899" as const;

const [to, amountText = "0.2", symbol = "AMD"] = process.argv.slice(2);
const pub = createPublicClient({ chain: robinhoodTestnet, transport: http(RPC) });
const version = String(await pub.request({ method: "web3_clientVersion" as never }));
if (!/anvil/i.test(version)) throw new Error(`refusing: ${RPC} is not an anvil fork (${version})`);

for (const route of POOL_V2_TESTNET.swap!.routes) {
  const id = keccak256(route);
  const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [id, ROUTE_SLOT]));
  await pub.request({ method: "anvil_setStorageAt" as never, params: [POOL, slot, `0x${"0".repeat(63)}1`] as never });
  if (!(await pub.readContract({ address: POOL, abi: poolAbi, functionName: "routeAllowed", args: [id] }))) {
    throw new Error("route storage slot is wrong");
  }
}
console.log(`routes open on the fork: ${POOL_V2_TESTNET.swap!.routes.length}`);

if (to) {
  const asset = POOL_V2_TESTNET.assets.find((a) => a.symbol === symbol);
  if (!asset) throw new Error(`unknown asset ${symbol}`);
  const amount = parseUnits(amountText, asset.decimals);
  const them = decodeAddress(to, { network: "testnet", pool: POOL });

  await pub.request({ method: "anvil_impersonateAccount" as never, params: [DEPLOYER] as never });
  await pub.request({ method: "anvil_setBalance" as never, params: [DEPLOYER, "0x56BC75E2D63100000"] as never });
  const w = createWalletClient({ chain: robinhoodTestnet, transport: http(RPC), account: DEPLOYER });
  const bal = await pub.readContract({ address: asset.address, abi: erc20Abi, functionName: "balanceOf", args: [DEPLOYER] });
  if (bal < amount) throw new Error(`the deployer holds only ${bal} raw ${symbol} on the fork`);

  const approve = await w.writeContract({ address: asset.address, abi: erc20Abi, functionName: "approve", args: [POOL, amount] });
  await pub.waitForTransactionReceipt({ hash: approve });
  const rho = randomField();
  const partial = partialCommitment(them.npk, rho, 0n);
  const note: Note = { npk: them.npk, asset: assetField(asset.address), value: amount, rho, policyHash: 0n };
  const sealed = sealOpening(them.kemPublicKey, note, completeCommitment(partial, note.asset, amount));
  const hash = await w.writeContract({ address: POOL, abi: poolAbi, functionName: "shield", args: [asset.address, amount, partial, bytesToHex(sealed) as Hex] });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error("shield reverted");
  console.log(`shielded ${amountText} ${symbol} to ${to.slice(0, 16)}… in block ${r.blockNumber}`);
}
