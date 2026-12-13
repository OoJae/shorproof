import { useCallback, useEffect, useMemo, useState } from "react";
import { decodeRoute, minFeeFor, type OwnedOrder, type RelayerInfo, shortAddress } from "@shorproof/sdk";
import { type Address, erc20Abi, isAddress } from "viem";
import { type AssetMeta, assetByAddress, DEPLOYMENT, EXPLORER, INDEXER_URL, ON_OTHER_POOL, POOL_CHOICES, publicClient, SWAP_PAIRS, switchPool } from "../lib/config";
import type { Connected } from "../lib/evm";
import { errorText, fmt, parseAmount, shortHex } from "../lib/format";
import { batchClosesAt, NeedsMergeError, type PrivateWallet, type SubmitVia, type SwapQuote, type SyncState } from "../lib/privateWallet";
import { prover } from "../prover/client";
import { Button, Card, Field, Notice } from "./ui";

type Tab = "shield" | "swap" | "send" | "withdraw" | "receive";
const TABS: Tab[] = SWAP_PAIRS.length ? ["shield", "swap", "send", "withdraw", "receive"] : ["shield", "send", "withdraw", "receive"];
interface Activity {
  label: string;
  hash: string;
  at: number;
}

export function Dashboard({ wallet, evm, onConnect }: { wallet: PrivateWallet; evm: Connected | null; onConnect: () => void }) {
  const [state, setState] = useState<SyncState>(() => wallet.state());
  const [syncing, setSyncing] = useState(false);
  const [syncErr, setSyncErr] = useState<string | null>(null);
  const [proverInfo, setProverInfo] = useState<string>("Loading the prover…");
  const [relayer, setRelayer] = useState<RelayerInfo | null | "error">(null);
  const [tab, setTab] = useState<Tab>("shield");
  const [activity, setActivity] = useState<Activity[]>([]);

  const refresh = useCallback(async () => {
    setSyncing(true);
    setSyncErr(null);
    try {
      setState(await wallet.sync());
    } catch (e) {
      setSyncErr(errorText(e));
    } finally {
      setSyncing(false);
    }
  }, [wallet]);

  useEffect(() => {
    void refresh();
    prover
      .warm()
      .then((r) => setProverInfo(`Prover ready · ${r.threads} thread${r.threads === 1 ? "" : "s"}`))
      .catch((e) => setProverInfo(`Prover failed to load: ${errorText(e)}`));
    wallet
      .relayerInfo()
      .then(setRelayer)
      .catch(() => setRelayer("error"));
  }, [wallet, refresh]);

  const done = (label: string, hash: string) => {
    setActivity((a) => [{ label, hash, at: Date.now() }, ...a]);
    setState(wallet.state());
  };

  // While an order waits for its batch, look for the settlement every 30 s.
  const waiting = state.orders.some((o) => o.state === "open");
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => void wallet.sync().then(setState, () => undefined), 30_000);
    return () => clearInterval(t);
  }, [wallet, waiting]);

  const held = state.balances.filter((b) => b.total > 0n);

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:items-start">
      {/* Phones: balance, then actions, then the explainer. Desktop: actions fill the right column. */}
      <div className="order-1 lg:order-none lg:col-start-1 lg:row-start-1">
        <Card className="space-y-4">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="label">Private balance</h2>
            <button className="text-xs text-ash hover:text-bone" onClick={refresh} disabled={syncing}>
              {syncing ? "Syncing…" : "Refresh"}
            </button>
          </div>
          {held.length === 0 ? (
            <p className="text-ash">{syncing && state.syncedBlock === 0n ? "Scanning the pool for your notes…" : "Nothing shielded yet. Shield test stock tokens to start."}</p>
          ) : (
            <ul className="divide-y divide-rule" data-testid="balances">
              {held.map((b) => {
                const meta = DEPLOYMENT.assets.find((a) => a.address === b.asset)!;
                return (
                  <li key={b.asset} className="flex items-baseline justify-between py-2.5">
                    <span>
                      <span className="font-medium">{meta.symbol}</span>
                      <span className="ml-2 text-xs text-ash">
                        {b.notes.length} note{b.notes.length === 1 ? "" : "s"}
                      </span>
                    </span>
                    <span className="font-mono tabular" data-testid={`balance-${meta.symbol}`}>
                      {fmt(b.total, meta.decimals)}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          {syncErr && <Notice tone="error">Sync failed: {syncErr}</Notice>}
          <p className="font-mono text-[11px] leading-relaxed text-ash">
            {state.syncedBlock > 0n ? `Block ${state.syncedBlock.toLocaleString("en-US")} · ${state.leafCount} notes in the pool, all scanned here` : "Not synced yet"}
            <br />
            {INDEXER_URL && state.source && (
              <>
                {state.source === "indexer"
                  ? "Pool data from the indexer, root checked with the Pool"
                  : `Pool data read from Pool events over the RPC${state.indexerError ? ` (the indexer didn't work: ${state.indexerError})` : ""}`}
                <br />
              </>
            )}
            {proverInfo}
          </p>
          <PoolLine />
        </Card>
        {DEPLOYMENT.batch && state.orders.length > 0 && <OrdersCard wallet={wallet} orders={state.orders} onDone={done} />}
      </div>

      <div className="order-3 space-y-5 lg:order-none lg:col-start-1 lg:row-start-2">
        <Card className="space-y-3">
          <h2 className="label">How private is this?</h2>
          <ul className="space-y-2 text-sm text-ash">
            <li>Deposits are public: everyone sees your wallet put tokens in.</li>
            <li>What happens inside is not. Sends and withdrawals prove ownership with a zero-knowledge proof made in this browser.</li>
            <li>
              Note contents are sealed with X-Wing (ML-KEM-768 + X25519), so recorded ciphertexts stay closed even after Q-Day. Fund
              safety still rests on BN254 in v1; see the{" "}
              <a className="text-bone underline underline-offset-4" href="https://shorproof.dev/claims" target="_blank" rel="noreferrer">
                claims matrix
              </a>
              .
            </li>
            {SWAP_PAIRS.length > 0 && (
              <li>
                Swaps trade on a public Uniswap pool, so the trade itself (pair, size, price) is visible. Which account made it
                isn't: the relayer submits it and the output becomes a new private note.
              </li>
            )}
            {DEPLOYMENT.batch && (
              <li>
                Batch orders hide more: the side, size and limit are sealed to the solver and never appear on-chain. Each batch
                shows only its pair and totals, so a lone order's size shows through them; orders hide best in busy batches.
              </li>
            )}
            <li>The pool is small. Timing and amounts can still link a deposit to a withdrawal.</li>
          </ul>
        </Card>

        {activity.length > 0 && (
          <Card className="space-y-3">
            <h2 className="label">This session</h2>
            <ul className="space-y-2 text-sm">
              {activity.map((a) => (
                <li key={a.hash} className="flex justify-between gap-3">
                  <span>{a.label}</span>
                  <a className="font-mono text-xs text-copper hover:underline" href={`${EXPLORER}/tx/${a.hash}`} target="_blank" rel="noreferrer">
                    {shortHex(a.hash)}
                  </a>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </div>

      <Card className="order-2 space-y-5 lg:order-none lg:col-start-2 lg:row-span-2 lg:row-start-1">
        <div role="tablist" className="flex gap-1 rounded-lg border border-rule bg-onyx p-1">
          {TABS.map((t) => (
            <button
              key={t}
              role="tab"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
              className={`min-w-0 flex-1 rounded-md px-1 py-2 text-[13px] capitalize transition-colors sm:px-3 sm:text-sm ${tab === t ? "bg-graphite text-bone" : "text-ash hover:text-bone"}`}
            >
              {t}
            </button>
          ))}
        </div>
        {tab === "shield" && <ShieldPanel wallet={wallet} evm={evm} onConnect={onConnect} onDone={done} />}
        {tab === "swap" && <SwapPanel wallet={wallet} relayer={relayer} state={state} onDone={done} />}
        {tab === "send" && <SpendPanel kind="send" wallet={wallet} evm={evm} relayer={relayer} state={state} onConnect={onConnect} onDone={done} />}
        {tab === "withdraw" && <SpendPanel kind="withdraw" wallet={wallet} evm={evm} relayer={relayer} state={state} onConnect={onConnect} onDone={done} />}
        {tab === "receive" && <ReceivePanel wallet={wallet} />}
      </Card>
    </div>
  );
}

function AssetSelect({
  value,
  onChange,
  options = DEPLOYMENT.assets,
  compact,
}: {
  value: Address;
  onChange: (a: Address) => void;
  options?: AssetMeta[];
  compact?: boolean;
}) {
  return (
    <select className="field" value={value} onChange={(e) => onChange(e.target.value as Address)}>
      {options.map((a) => (
        <option key={a.address} value={a.address}>
          {compact ? a.symbol : `${a.symbol} · ${a.name}`}
        </option>
      ))}
    </select>
  );
}

function Steps({ steps }: { steps: string[] }) {
  if (!steps.length) return null;
  return (
    <ol className="space-y-1 font-mono text-xs text-ash" aria-live="polite">
      {steps.map((s, i) => (
        <li key={i} className={i === steps.length - 1 ? "text-bone" : ""}>
          {s}
        </li>
      ))}
    </ol>
  );
}

function ShieldPanel({
  wallet,
  evm,
  onConnect,
  onDone,
}: {
  wallet: PrivateWallet;
  evm: Connected | null;
  onConnect: () => void;
  onDone: (label: string, hash: string) => void;
}) {
  const [asset, setAsset] = useState<Address>(DEPLOYMENT.assets[0]!.address);
  const [amountText, setAmountText] = useState("");
  const [publicBal, setPublicBal] = useState<bigint | null>(null);
  const [steps, setSteps] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const meta = DEPLOYMENT.assets.find((a) => a.address === asset)!;
  const amount = parseAmount(amountText, meta.decimals);

  useEffect(() => {
    setPublicBal(null);
    if (!evm) return;
    let live = true;
    publicClient
      .readContract({ address: asset, abi: erc20Abi, functionName: "balanceOf", args: [evm.address] })
      .then((b) => live && setPublicBal(b))
      .catch(() => live && setPublicBal(null));
    return () => {
      live = false;
    };
  }, [asset, evm, busy]);

  async function go() {
    if (!evm || !amount) return;
    setBusy(true);
    setErr(null);
    setSteps([]);
    try {
      const h = await wallet.shield(evm, asset, amount, (s) => setSteps((x) => [...x, s]));
      setSteps((x) => [...x, "Shielded. The note is yours alone."]);
      setAmountText("");
      onDone(`Shielded ${fmt(amount, meta.decimals)} ${meta.symbol}`, h);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-ash">
        Move test stock tokens from your wallet into the pool. The deposit itself is public; what you do with it afterwards isn't.
      </p>
      <Field label="Asset">
        <AssetSelect value={asset} onChange={setAsset} />
      </Field>
      <Field
        label="Amount"
        hint={
          evm && publicBal !== null ? (
            <button className="hover:text-bone" onClick={() => setAmountText(fmt(publicBal, meta.decimals, 18).replace(/,/g, ""))}>
              Wallet balance: {fmt(publicBal, meta.decimals)} {meta.symbol} (use max)
            </button>
          ) : undefined
        }
      >
        <input className="field tabular" inputMode="decimal" placeholder="0.0" value={amountText} onChange={(e) => setAmountText(e.target.value)} />
      </Field>
      {!evm ? (
        <Button onClick={onConnect}>Connect a wallet to shield</Button>
      ) : (
        <Button busy={busy} disabled={!amount || (publicBal !== null && amount > publicBal)} onClick={go}>
          Shield {amount ? `${fmt(amount, meta.decimals)} ${meta.symbol}` : ""}
        </Button>
      )}
      <Steps steps={steps} />
      {err && <Notice tone="error">{err}</Notice>}
      <p className="text-xs text-ash">
        Need test tokens? Use the Robinhood Chain testnet faucet. Each asset has a pool cap of 1,000 shares while we're on testnet.
      </p>
    </div>
  );
}

const SLIPPAGES = [50, 100, 300] as const;
/** A quote older than this is refreshed before it's used. */
const QUOTE_TTL_MS = 30_000;

/** Every asset on at least one route, and for each, what it can be swapped into. */
const SELLABLE: AssetMeta[] = DEPLOYMENT.assets.filter((x) => SWAP_PAIRS.some((p) => p.a.address === x.address || p.b.address === x.address));
const counterparts = (sell: Address): AssetMeta[] =>
  SWAP_PAIRS.flatMap((p) => (p.a.address === sell ? [p.b] : p.b.address === sell ? [p.a] : []));

function SwapPanel({
  wallet,
  relayer,
  state,
  onDone,
}: {
  wallet: PrivateWallet;
  relayer: RelayerInfo | null | "error";
  state: SyncState;
  onDone: (label: string, hash: string) => void;
}) {
  const firstHeld = SELLABLE.find((a) => state.balances.some((b) => b.asset === a.address && b.total > 0n)) ?? SELLABLE[0]!;
  const [sell, setSell] = useState<Address>(firstHeld.address);
  const [buy, setBuy] = useState<Address>(counterparts(firstHeld.address)[0]!.address);
  const [amountText, setAmountText] = useState("");
  const [slippage, setSlippage] = useState<number>(SLIPPAGES[0]);
  const [quote, setQuote] = useState<SwapQuote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [steps, setSteps] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [needsMerge, setNeedsMerge] = useState(false);
  const [mode, setMode] = useState<"now" | "batch">(DEPLOYMENT.batch ? "batch" : "now");
  const batch = mode === "batch";
  const sellMeta = SELLABLE.find((a) => a.address === sell)!;
  const buyMeta = counterparts(sell).find((a) => a.address === buy) ?? counterparts(sell)[0]!;
  const amount = parseAmount(amountText, sellMeta.decimals);
  const balance = state.balances.find((b) => b.asset === sell)?.total ?? 0n;
  const haveRelayer = relayer !== null && relayer !== "error";
  const fee = haveRelayer ? minFeeFor(relayer, sell) : 0n;
  const tooMuch = amount !== null && amount + fee > balance;
  const solverOk = haveRelayer && !!relayer.solver?.pools.some((p) => p.toLowerCase() === DEPLOYMENT.pool.toLowerCase());

  // Keep the buy side valid when the sell side changes.
  useEffect(() => {
    if (!counterparts(sell).some((a) => a.address === buy)) setBuy(counterparts(sell)[0]!.address);
  }, [sell, buy]);

  // Quote as the user types (debounced). Quotes are read-only calls to the pool's quoter.
  useEffect(() => {
    setQuote(null);
    setQuoteErr(null);
    if (!amount || !haveRelayer || busy) return;
    let live = true;
    const t = setTimeout(() => {
      setQuoting(true);
      wallet.quote(sell, buyMeta.address, amount, slippage).then(
        (q) => {
          if (!live) return;
          setQuote(q);
          setQuoting(false);
        },
        (e) => {
          if (!live) return;
          setQuoteErr(errorText(e));
          setQuoting(false);
        },
      );
    }, 400);
    return () => {
      live = false;
      clearTimeout(t);
      setQuoting(false);
    };
    // amountText stands in for amount (a fresh bigint each render); busy: no re-quoting mid-swap.
  }, [wallet, sell, buyMeta.address, amountText, slippage, haveRelayer, busy]);

  async function go() {
    if (!quote) return;
    setBusy(true);
    setErr(null);
    setSteps([]);
    setNeedsMerge(false);
    try {
      const q = Date.now() - quote.at > QUOTE_TTL_MS ? await wallet.quote(quote.sell.address, quote.buy.address, quote.amountIn, quote.slippageBps) : quote;
      if (batch) {
        const { hash, order } = await wallet.placeOrder(q, (s) => setSteps((x) => [...x, s]));
        setSteps((x) => [
          ...x,
          order
            ? `Order placed. Its batch closes at ${clock(batchClosesAt(order))}; the solver settles it shortly after.`
            : "Order placed. It shows under Your orders after the next sync.",
        ]);
        setAmountText("");
        onDone(`Batch order: ${fmt(q.amountIn, q.sell.decimals)} ${q.sell.symbol} → ${q.buy.symbol}`, hash);
        return;
      }
      const { hash, amountOut } = await wallet.swap(q, (s) => setSteps((x) => [...x, s]));
      setSteps((x) => [...x, `Swapped. Received ${fmt(amountOut, q.buy.decimals)} ${q.buy.symbol} as a private note.`]);
      setAmountText("");
      onDone(`Swapped ${fmt(q.amountIn, q.sell.decimals)} ${q.sell.symbol} → ${fmt(amountOut, q.buy.decimals)} ${q.buy.symbol}`, hash);
    } catch (e) {
      if (e instanceof NeedsMergeError) setNeedsMerge(true);
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function merge() {
    setBusy(true);
    setErr(null);
    setSteps([]);
    try {
      const h = await wallet.merge(sell, { kind: "relayer" }, (s) => setSteps((x) => [...x, s]));
      setSteps((x) => [...x, "Merged two notes into one."]);
      setNeedsMerge(false);
      onDone(`Merged ${sellMeta.symbol} notes`, h);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const maxIn = balance > fee ? balance - fee : 0n;

  return (
    <div className="space-y-4">
      {DEPLOYMENT.batch && (
        <div role="radiogroup" aria-label="How to trade" className="flex gap-1 rounded-lg border border-rule bg-onyx p-1">
          {(["batch", "now"] as const).map((m) => (
            <button
              key={m}
              role="radio"
              aria-checked={mode === m}
              onClick={() => setMode(m)}
              className={`flex-1 rounded-md px-3 py-1.5 text-sm transition-colors ${mode === m ? "bg-graphite text-bone" : "text-ash hover:text-bone"}`}
            >
              {m === "batch" ? "Batch order" : "Swap now"}
            </button>
          ))}
        </div>
      )}
      <p className="text-sm text-ash">
        {batch
          ? "Join the next batch auction. Your order's side, size and limit are sealed to the solver and never appear on-chain. Every order in a 10-minute batch fills at one price, and what you receive becomes a new note only you can open."
          : "Trade one private balance for another. The swap runs on Uniswap v4 through the pool, submitted by the relayer, and what you receive becomes a new note only you can open."}
      </p>
      <Field
        label="You pay"
        hint={
          <button className="hover:text-bone" disabled={maxIn === 0n} onClick={() => setAmountText(fmt(maxIn, sellMeta.decimals, 18).replace(/,/g, ""))}>
            Private balance: {fmt(balance, sellMeta.decimals)} {sellMeta.symbol}
            {maxIn > 0n ? " (use max)" : ""}
          </button>
        }
      >
        <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2">
          <AssetSelect value={sell} onChange={setSell} options={SELLABLE} compact />
          <input className="field tabular" inputMode="decimal" placeholder="0.0" value={amountText} onChange={(e) => setAmountText(e.target.value)} />
        </div>
      </Field>
      <div className="flex justify-center">
        <button
          className="rounded-full border border-rule px-3 py-1 text-xs text-ash hover:border-ash hover:text-bone"
          aria-label="Swap direction"
          onClick={() => {
            setSell(buyMeta.address);
            setBuy(sell);
            setAmountText("");
          }}
        >
          ⇅ Flip
        </button>
      </div>
      <Field label="You receive">
        <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2">
          <AssetSelect value={buyMeta.address} onChange={setBuy} options={counterparts(sell)} compact />
          <div className="field tabular text-ash" data-testid="swap-quote">
            {quoting ? "Quoting…" : quote ? `≈ ${fmt(quote.quoted, buyMeta.decimals)}` : "—"}
          </div>
        </div>
      </Field>

      <fieldset className="space-y-1.5">
        <legend className="label mb-1.5">{batch ? "Limit below today's price" : "Max slippage"}</legend>
        <div className="flex gap-1 rounded-lg border border-rule bg-onyx p-1">
          {SLIPPAGES.map((b) => (
            <button
              key={b}
              aria-pressed={slippage === b}
              onClick={() => setSlippage(b)}
              className={`flex-1 rounded-md px-3 py-1.5 text-sm transition-colors ${slippage === b ? "bg-graphite text-bone" : "text-ash hover:text-bone"}`}
            >
              {b / 100}%
            </button>
          ))}
        </div>
      </fieldset>

      {quote && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" data-testid="swap-terms">
          <dt className="text-ash">{batch ? "Limit (least you accept)" : "Minimum received"}</dt>
          <dd className="text-right font-mono tabular">
            {fmt(quote.minOut, buyMeta.decimals)} {buyMeta.symbol}
          </dd>
          <dt className="text-ash">{batch ? "Solver fee" : "Relayer fee"}</dt>
          <dd className="text-right font-mono tabular">
            {fmt(quote.fee, sellMeta.decimals)} {sellMeta.symbol}
          </dd>
          {batch ? (
            <>
              <dt className="text-ash">Batch closes</dt>
              <dd className="text-right text-ash">{clock(nextBatchClose())}, then settles at one price</dd>
            </>
          ) : (
            <>
              <dt className="text-ash">Route</dt>
              <dd className="text-right text-ash">Uniswap v4 · {decodeRoute(quote.pair.route).fee / 10_000}% pool</dd>
            </>
          )}
        </dl>
      )}
      {tooMuch && <Notice tone="warn">That's more than your private {sellMeta.symbol} balance after the {batch ? "solver" : "relayer"} fee.</Notice>}
      {quoteErr && <Notice tone="error">No quote: {quoteErr}</Notice>}
      {relayer === "error" && <Notice tone="error">The relayer isn't reachable right now, and swaps and orders go through it.</Notice>}
      {relayer === null && <Notice>Swaps and orders are submitted by the relayer, and this build has none configured.</Notice>}
      {batch && haveRelayer && !solverOk && <Notice tone="error">The relayer doesn't run a batch solver for this pool right now. Use Swap now.</Notice>}

      <Button busy={busy} disabled={!quote || tooMuch || !haveRelayer || (batch && !solverOk)} onClick={go}>
        {batch ? "Place sealed order" : "Swap privately"}
      </Button>
      {needsMerge && (
        <Button variant="ghost" busy={busy} onClick={merge}>
          Merge two {sellMeta.symbol} notes first
        </Button>
      )}
      <Steps steps={steps} />
      {err && <Notice tone="error">{err}</Notice>}
      <p className="text-xs text-ash">
        {batch
          ? "If the batch price doesn't reach your limit, the order is refunded and the solver keeps its fee. You can cancel an open order at any time; then the amount and the fee both come back."
          : "If the price moves past your limit before the swap lands, the pool refuses it and nothing is spent."}{" "}
        Testnet pools are thin: small sizes get the best prices.
      </p>
    </div>
  );
}

function SpendPanel({
  kind,
  wallet,
  evm,
  relayer,
  state,
  onConnect,
  onDone,
}: {
  kind: "send" | "withdraw";
  wallet: PrivateWallet;
  evm: Connected | null;
  relayer: RelayerInfo | null | "error";
  state: SyncState;
  onConnect: () => void;
  onDone: (label: string, hash: string) => void;
}) {
  const firstHeld = state.balances.find((b) => b.total > 0n)?.asset ?? DEPLOYMENT.assets[0]!.address;
  const [asset, setAsset] = useState<Address>(firstHeld);
  const [to, setTo] = useState("");
  const [amountText, setAmountText] = useState("");
  const [steps, setSteps] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [needsMerge, setNeedsMerge] = useState(false);
  const meta = DEPLOYMENT.assets.find((a) => a.address === asset)!;
  const amount = parseAmount(amountText, meta.decimals);
  const balance = state.balances.find((b) => b.asset === asset);
  const haveRelayer = relayer !== null && relayer !== "error";
  const [useRelayer, setUseRelayer] = useState(true);
  const viaRelayer = haveRelayer && useRelayer;
  const fee = viaRelayer ? minFeeFor(relayer, asset) : 0n;
  const canSubmit = viaRelayer || !!evm;

  const toOk = useMemo(() => {
    if (kind === "withdraw") return isAddress(to.trim());
    const t = to.trim().toLowerCase();
    return t.startsWith("tshor1") && t.length > 1000;
  }, [kind, to]);

  const via = (): SubmitVia => (viaRelayer ? { kind: "relayer" } : { kind: "wallet", evm: evm! });

  async function go() {
    if (!amount) return;
    setBusy(true);
    setErr(null);
    setSteps([]);
    setNeedsMerge(false);
    try {
      const h = await wallet.spend({ kind, asset, amount, to: to.trim(), via: via() }, (s) => setSteps((x) => [...x, s]));
      setSteps((x) => [...x, kind === "send" ? "Sent privately." : "Withdrawn."]);
      setAmountText("");
      onDone(`${kind === "send" ? "Sent" : "Withdrew"} ${fmt(amount, meta.decimals)} ${meta.symbol}`, h);
    } catch (e) {
      if (e instanceof NeedsMergeError) setNeedsMerge(true);
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function merge() {
    setBusy(true);
    setErr(null);
    setSteps([]);
    try {
      const h = await wallet.merge(asset, via(), (s) => setSteps((x) => [...x, s]));
      setSteps((x) => [...x, "Merged two notes into one."]);
      setNeedsMerge(false);
      onDone(`Merged ${meta.symbol} notes`, h);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-ash">
        {kind === "send"
          ? "Pay another Shorproof account. Nobody but the two of you learns the amount or who paid whom."
          : "Take tokens out of the pool to any address. A fresh address that has never touched your deposit wallet keeps them unlinked."}
      </p>
      <Field label="Asset" hint={balance ? `Private balance: ${fmt(balance.total, meta.decimals)} ${meta.symbol}` : undefined}>
        <AssetSelect value={asset} onChange={setAsset} />
      </Field>
      <Field label={kind === "send" ? "Recipient's Shorproof address" : "Withdraw to (0x address)"}>
        {kind === "send" ? (
          <textarea
            className="field min-h-24 resize-y break-all text-xs"
            placeholder="tshor1…"
            spellCheck={false}
            autoComplete="off"
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        ) : (
          <input className="field" placeholder="0x…" spellCheck={false} autoComplete="off" value={to} onChange={(e) => setTo(e.target.value)} />
        )}
      </Field>
      {kind === "withdraw" && evm && to.trim().toLowerCase() === evm.address.toLowerCase() && (
        <Notice tone="warn">This is your connected wallet. Withdrawing back to it links the withdrawal to your deposits.</Notice>
      )}
      <Field
        label="Amount"
        hint={fee > 0n ? `Relayer fee: ${fmt(fee, meta.decimals)} ${meta.symbol}, taken from your private balance.` : undefined}
      >
        <input className="field tabular" inputMode="decimal" placeholder="0.0" value={amountText} onChange={(e) => setAmountText(e.target.value)} />
      </Field>

      <fieldset className="space-y-2">
        <legend className="label mb-1.5">Submitted by</legend>
        <label className={`flex items-start gap-2.5 text-sm ${haveRelayer ? "" : "opacity-50"}`}>
          <input type="radio" className="mt-1 accent-[var(--color-copper)]" disabled={!haveRelayer} checked={viaRelayer} onChange={() => setUseRelayer(true)} />
          <span>
            The relayer <span className="text-ash">· recommended: your wallet never appears in the transaction</span>
            {relayer === null && <span className="block text-xs text-ash">No relayer configured for this build.</span>}
            {relayer === "error" && <span className="block text-xs text-danger">The relayer isn't reachable right now.</span>}
          </span>
        </label>
        <label className="flex items-start gap-2.5 text-sm">
          <input type="radio" className="mt-1 accent-[var(--color-copper)]" checked={!viaRelayer} onChange={() => setUseRelayer(false)} />
          <span>
            My connected wallet <span className="text-ash">· pays gas, and links your wallet to this spend</span>
          </span>
        </label>
      </fieldset>

      {!canSubmit ? (
        <Button onClick={onConnect}>Connect a wallet to submit</Button>
      ) : (
        <Button busy={busy} disabled={!amount || !toOk} onClick={go}>
          {kind === "send" ? "Send privately" : "Withdraw"}
        </Button>
      )}
      {needsMerge && (
        <Button variant="ghost" busy={busy} onClick={merge}>
          Merge two {meta.symbol} notes first
        </Button>
      )}
      <Steps steps={steps} />
      {err && <Notice tone="error">{err}</Notice>}
    </div>
  );
}

/** Local wall-clock time of a unix timestamp, e.g. "18:40". */
const clock = (unixSeconds: number) => new Date(unixSeconds * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
/** When the batch an order placed now would join closes. */
const nextBatchClose = () => (Math.floor(Date.now() / 1000 / 600) + 1) * 600;
const assetOf = (field: bigint) => assetByAddress(`0x${field.toString(16).padStart(40, "0")}`);

function PoolLine() {
  const others = POOL_CHOICES.filter((v) => v !== DEPLOYMENT.version);
  if (!others.length) return null;
  return (
    <p className="border-t border-rule pt-3 text-xs text-ash">
      On Pool {DEPLOYMENT.version}
      {ON_OTHER_POOL ? " (an earlier pool)" : ""}. Each pool has its own keys and notes.{" "}
      {others.map((v) => (
        <button key={v} className="text-bone underline underline-offset-4 hover:text-copper" onClick={() => switchPool(v)}>
          {ON_OTHER_POOL ? `Back to Pool ${v}` : `Open Pool ${v} for older notes`}
        </button>
      ))}
      <span className="block">Switching reloads the app; unlock again with the same password.</span>
    </p>
  );
}

const ORDER_STATE: Record<OwnedOrder["state"], string> = {
  open: "Waiting for its batch",
  filled: "Filled",
  refunded: "Refunded: the price missed the limit",
  cancelled: "Cancelled",
};

function OrdersCard({ wallet, orders, onDone }: { wallet: PrivateWallet; orders: OwnedOrder[]; onDone: (label: string, hash: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [steps, setSteps] = useState<string[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const id = (o: OwnedOrder) => `${o.batchKey.toString(16)}:${o.slot}`;

  async function cancel(o: OwnedOrder) {
    setBusy(id(o));
    setErr(null);
    setSteps([]);
    try {
      const h = await wallet.cancelOrder(o, (s) => setSteps((x) => [...x, s]));
      setSteps((x) => [...x, "Cancelled. The amount and the fee are back in your private balance."]);
      onDone("Cancelled a batch order", h);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  const now = Date.now() / 1000;
  return (
    <Card className="mt-5 space-y-3">
      <h2 className="label">Your orders</h2>
      <ul className="divide-y divide-rule text-sm" data-testid="orders">
        {[...orders].reverse().map((o) => {
          const sell = assetOf(o.side ? o.tokenB : o.tokenA);
          const buy = assetOf(o.side ? o.tokenA : o.tokenB);
          const closes = batchClosesAt(o);
          const out = o.output ? assetOf(o.output.note.asset) : undefined;
          return (
            <li key={id(o)} className="space-y-1 py-2.5">
              <div className="flex items-baseline justify-between gap-3">
                <span>
                  {fmt(o.amountIn, sell?.decimals ?? 18)} {sell?.symbol ?? "?"} → {buy?.symbol ?? "?"}
                </span>
                <span className="font-mono text-xs text-ash">
                  limit {fmt(o.minOut, buy?.decimals ?? 18)} {buy?.symbol ?? ""}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3 text-xs text-ash">
                <span>
                  {o.state !== "open"
                    ? ORDER_STATE[o.state]
                    : now < closes
                      ? `${ORDER_STATE.open}, closes ${clock(closes)}`
                      : now < closes + 300
                        ? "Batch closed, settling…"
                        : "Not settled yet. Cancel to take it back"}
                  {o.output && o.output.note.value > 0n && (
                    <>
                      {" "}
                      · {o.state === "filled" ? "received" : "returned"} {fmt(o.output.note.value, out?.decimals ?? 18)} {out?.symbol ?? ""}
                    </>
                  )}
                </span>
                {o.state === "open" && (
                  <Button variant="ghost" busy={busy === id(o)} disabled={busy !== null && busy !== id(o)} onClick={() => cancel(o)}>
                    Cancel
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <Steps steps={steps} />
      {err && <Notice tone="error">{err}</Notice>}
    </Card>
  );
}

function ReceivePanel({ wallet }: { wallet: PrivateWallet }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-4">
      <p className="text-sm text-ash">
        Share this address to be paid privately. It's long because it carries a post-quantum (ML-KEM) public key; short handles
        come later. Senders only learn this address, never your balance.
      </p>
      <div className="flex items-center justify-between gap-3">
        <span className="font-mono text-sm" title={wallet.address}>
          {shortAddress(wallet.address)}
        </span>
        <Button
          variant="ghost"
          onClick={async () => {
            await navigator.clipboard.writeText(wallet.address);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? "Copied" : "Copy address"}
        </Button>
      </div>
      <pre className="max-h-48 overflow-auto rounded-md border border-rule bg-onyx p-3 font-mono text-[10px] leading-relaxed break-all whitespace-pre-wrap text-ash" data-testid="shor-address">
        {wallet.address}
      </pre>
      <p className="text-xs text-ash">To receive to a normal 0x address instead, the sender withdraws to it.</p>
    </div>
  );
}
