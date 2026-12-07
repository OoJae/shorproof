/**
 * The user's ordinary EVM wallet (MetaMask, Rabby, …), used for public actions only: approving
 * and shielding tokens, or submitting a spend yourself when no relayer is set.
 * Private keys for notes never touch it.
 */
import { type Address, createWalletClient, custom, type EIP1193Provider, type WalletClient } from "viem";
import { CHAIN, RPC_URL } from "./config";

export interface InjectedWallet {
  id: string;
  name: string;
  icon?: string;
  provider: EIP1193Provider;
}

interface Eip6963Detail {
  info: { uuid: string; name: string; icon: string; rdns: string };
  provider: EIP1193Provider;
}

/** EIP-6963 discovery, with `window.ethereum` as a fallback for older wallets. */
export function discoverWallets(onChange: (w: InjectedWallet[]) => void): () => void {
  const found = new Map<string, InjectedWallet>();
  const onAnnounce = (ev: Event) => {
    const d = (ev as CustomEvent<Eip6963Detail>).detail;
    if (!d?.provider || !d.info?.uuid) return;
    found.set(d.info.rdns || d.info.uuid, { id: d.info.rdns || d.info.uuid, name: d.info.name, icon: d.info.icon, provider: d.provider });
    onChange([...found.values()]);
  };
  window.addEventListener("eip6963:announceProvider", onAnnounce);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  const legacy = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
  const t = setTimeout(() => {
    if (found.size === 0 && legacy) {
      found.set("injected", { id: "injected", name: "Browser wallet", provider: legacy });
      onChange([...found.values()]);
    }
  }, 300);
  return () => {
    clearTimeout(t);
    window.removeEventListener("eip6963:announceProvider", onAnnounce);
  };
}

export interface Connected {
  wallet: InjectedWallet;
  address: Address;
  client: WalletClient;
}

export async function connect(wallet: InjectedWallet): Promise<Connected> {
  const accounts = (await wallet.provider.request({ method: "eth_requestAccounts" })) as Address[];
  const address = accounts[0];
  if (!address) throw new Error("the wallet returned no account");
  await ensureChain(wallet.provider);
  const client = createWalletClient({ account: address, chain: CHAIN, transport: custom(wallet.provider) });
  return { wallet, address, client };
}

export async function ensureChain(provider: EIP1193Provider): Promise<void> {
  const hex = `0x${CHAIN.id.toString(16)}` as const;
  const current = (await provider.request({ method: "eth_chainId" })) as string;
  if (current.toLowerCase() === hex) return;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw e;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: hex,
          chainName: CHAIN.name,
          nativeCurrency: CHAIN.nativeCurrency,
          rpcUrls: [RPC_URL],
          blockExplorerUrls: [CHAIN.blockExplorers.default.url],
        },
      ],
    });
  }
}
