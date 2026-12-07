import { useEffect, useRef, useState } from "react";
import type { Account } from "@shorproof/sdk";
import { Dashboard } from "./components/Dashboard";
import { Onboarding } from "./components/Onboarding";
import { Button, Notice, Seal } from "./components/ui";
import { CHAIN } from "./lib/config";
import { connect, type Connected, discoverWallets, type InjectedWallet } from "./lib/evm";
import { errorText, shortHex } from "./lib/format";
import { PrivateWallet } from "./lib/privateWallet";

const IDLE_LOCK_MS = 15 * 60 * 1000;

export function App() {
  const [wallet, setWallet] = useState<PrivateWallet | null>(null);
  const [evm, setEvm] = useState<Connected | null>(null);
  const [injected, setInjected] = useState<InjectedWallet[]>([]);
  const [picker, setPicker] = useState(false);
  const [connectErr, setConnectErr] = useState<string | null>(null);

  useEffect(() => discoverWallets(setInjected), []);

  // Lock (drop keys from memory) after 15 idle minutes.
  const lastActive = useRef(Date.now());
  useEffect(() => {
    if (!wallet) return;
    const bump = () => (lastActive.current = Date.now());
    const events = ["pointerdown", "keydown", "visibilitychange"] as const;
    events.forEach((e) => window.addEventListener(e, bump));
    const t = setInterval(() => {
      if (Date.now() - lastActive.current > IDLE_LOCK_MS) setWallet(null);
    }, 30_000);
    return () => {
      clearInterval(t);
      events.forEach((e) => window.removeEventListener(e, bump));
    };
  }, [wallet]);

  async function doConnect(w: InjectedWallet) {
    setPicker(false);
    setConnectErr(null);
    try {
      const c = await connect(w);
      setEvm(c);
      w.provider.on?.("accountsChanged", () => setEvm(null));
      w.provider.on?.("chainChanged", () => setEvm(null));
    } catch (e) {
      setConnectErr(errorText(e));
    }
  }

  function openConnect() {
    if (injected.length === 1) void doConnect(injected[0]!);
    else setPicker(true);
  }

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="border-b border-rule">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-2 px-4 py-3.5 sm:gap-4 sm:px-6">
          <a href="https://shorproof.dev" className="flex items-center gap-2.5 text-bone" aria-label="Shorproof home">
            <Seal />
            <span className="serif text-xl">Shorproof</span>
            <span className="hidden rounded border border-copper/50 px-1.5 py-0.5 font-mono text-[10px] tracking-wider text-copper uppercase min-[380px]:inline">Testnet</span>
          </a>
          <div className="flex items-center gap-1.5 sm:gap-2">
            {evm ? (
              <span className="rounded-md border border-rule px-3 py-2 font-mono text-xs text-ash" title={evm.address}>
                {shortHex(evm.address, 4)}
              </span>
            ) : (
              <Button variant="ghost" onClick={openConnect} disabled={injected.length === 0} title={injected.length ? undefined : "No browser wallet found"}>
                {injected.length ? (
                  <span>
                    Connect<span className="hidden sm:inline"> wallet</span>
                  </span>
                ) : (
                  <span>
                    No wallet<span className="hidden sm:inline"> found</span>
                  </span>
                )}
              </Button>
            )}
            {wallet && (
              <Button variant="ghost" onClick={() => setWallet(null)}>
                Lock
              </Button>
            )}
          </div>
        </div>
        {picker && (
          <div className="mx-auto flex max-w-6xl flex-wrap gap-2 px-4 pb-3 sm:px-6">
            {injected.map((w) => (
              <Button key={w.id} variant="ghost" onClick={() => doConnect(w)}>
                {w.icon && <img src={w.icon} alt="" className="size-4" />}
                {w.name}
              </Button>
            ))}
          </div>
        )}
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 space-y-4 px-4 py-8 sm:px-6 sm:py-12">
        {connectErr && <Notice tone="error">Couldn't connect: {connectErr}</Notice>}
        {wallet ? (
          <Dashboard wallet={wallet} evm={evm} onConnect={openConnect} />
        ) : (
          <Onboarding onReady={(a: Account) => setWallet(new PrivateWallet(a))} />
        )}
      </main>

      <footer className="border-t border-rule">
        <p className="mx-auto max-w-6xl px-4 py-5 text-xs leading-relaxed text-ash sm:px-6">
          {CHAIN.name} only. Unaudited software; test tokens have no value. Your recovery phrase and proofs never leave this browser.
          Shorproof is not affiliated with Robinhood Markets, Inc.
        </p>
      </footer>
    </div>
  );
}
