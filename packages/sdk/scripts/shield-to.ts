/**
 * TESTNET dev tool: shield test stock tokens from the deployer wallet straight to a Shorproof
 * address (`tshor1…`), e.g. to fund a web-app test account.
 *
 *   pnpm --filter @shorproof/sdk shield:to <tshor1-address | @file> <amount> [SYMBOL]
 *
 * `@file` reads the address from a file (addresses are ~2,000 characters). Needs .env
 * (TESTNET_DEPLOYER_PRIVATE_KEY). Refuses any chain but 46630.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, erc20Abi, http, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CURRENT_TESTNET_POOL, robinhoodTestnet } from "@shorproof/chain";
import {
  assetField,
  bytesToHex,
  completeCommitment,
  decodeAddress,
  type Hex,
  type Note,
  partialCommitment,
  poolAbi,
  randomField,
  sealOpening,
} from "../src";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
process.loadEnvFile(join(ROOT, ".env"));

const [addrArg, amountArg, symbol = "TSLA"] = process.argv.slice(2);
if (!addrArg || !amountArg) {
  console.error("usage: shield:to <tshor1-address | @file> <amount> [SYMBOL]");
  process.exit(2);
}
const encoded = addrArg.startsWith("@") ? readFileSync(addrArg.slice(1), "utf8") : addrArg;
const dep = CURRENT_TESTNET_POOL;
const to = decodeAddress(encoded, { network: "testnet", pool: dep.pool });
const token = dep.assets.find((a) => a.symbol === symbol.toUpperCase());
if (!token) throw new Error(`unknown asset ${symbol}; listed: ${dep.assets.map((a) => a.symbol).join(", ")}`);
const amount = parseUnits(amountArg, token.decimals);

const account = privateKeyToAccount(process.env.TESTNET_DEPLOYER_PRIVATE_KEY as Hex);
const transport = http(process.env.ROBINHOOD_TESTNET_RPC_URL || robinhoodTestnet.rpcUrls.default.http[0]);
const pub = createPublicClient({ chain: robinhoodTestnet, transport });
const wallet = createWalletClient({ account, chain: robinhoodTestnet, transport });
if ((await pub.getChainId()) !== 46630) throw new Error("testnet (46630) only");

const allowance = await pub.readContract({ address: token.address, abi: erc20Abi, functionName: "allowance", args: [account.address, dep.pool] });
if (allowance < amount) {
  const h = await wallet.writeContract({ address: token.address, abi: erc20Abi, functionName: "approve", args: [dep.pool, amount] });
  await pub.waitForTransactionReceipt({ hash: h });
}
const rho = randomField();
const partial = partialCommitment(to.npk, rho, 0n);
const note: Note = { npk: to.npk, asset: assetField(token.address), value: amount, rho, policyHash: 0n };
const cm = completeCommitment(partial, note.asset, amount);
const sealed = sealOpening(to.kemPublicKey, note, cm);
const hash = await wallet.writeContract({
  address: dep.pool,
  abi: poolAbi,
  functionName: "shield",
  args: [token.address, amount, partial, bytesToHex(sealed)],
});
const r = await pub.waitForTransactionReceipt({ hash });
if (r.status !== "success") throw new Error(`shield reverted: ${hash}`);
console.log(`shielded ${amountArg} ${token.symbol} to ${encoded.slice(0, 14)}…: ${robinhoodTestnet.blockExplorers.default.url}/tx/${hash} (block ${r.blockNumber})`);
