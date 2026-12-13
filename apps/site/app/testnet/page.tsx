import type { Metadata } from "next";
import { PageHero } from "@/components/ui/PageHero";
import { CONTRACTS, EXPLORER, TESTNET_TXS, type TestnetTx } from "@/lib/testnet";

export const metadata: Metadata = {
  title: "Live on testnet",
  description: "Shorproof's shielded pool on Robinhood Chain testnet: contracts and every transaction, with real zero-knowledge proofs.",
};

const figures = [
  { v: "$0.13", k: "per private transfer at today's Robinhood Chain mainnet gas price. Proof verification is about 3.5M of the 4.7M gas." },
  { v: "795 ms", k: "to generate the zero-knowledge proof for a private spend, on a laptop. About 0.35 s in the browser wallet." },
  { v: "1,264 B", k: "per sealed note: X-Wing (ML-KEM-768 + X25519) ciphertext plus the encrypted opening." },
];

const notYet = [
  "Private swaps run on two test routes (AMZN/AMD and PLTR/NFLX) through Uniswap v4 pools we deployed ourselves, because the testnet has no official one. Each pool holds about two shares a side, so prices move a lot.",
  "A batch hides each order's size only among other orders. When an order is alone on its side, the batch totals reveal its size, so orders hide best in busy windows. There is one solver, and we run it: it reads every order's terms (never whose) and could skip one, which the owner can then cancel for free.",
  "There is one relayer, and we run it. It sees your IP address and the withdrawal it submits, but not which deposit it spends. With few users, timing and amounts can still link deposits to withdrawals. That improves as the pool grows.",
  "The emergency layer (deposit caps, withdrawal rate limits, a time-limited guardian pause, the Shor Bounty canaries and the exit hatch) is live but unaudited, and on testnet a single key is both owner and guardian.",
  "The stock-token issuer can pause, blocklist or burn tokens, including tokens held by the pool.",
  "Unaudited. Testnet only. Proof soundness relies on BN254, which the Ethereum Foundation now treats as insecure, so there will be no mainnet pool on these proofs (see Honest claims).",
];

function Run({ title, intro, txs }: { title: string; intro: string; txs: TestnetTx[] }) {
  return (
    <section className="mt-20" aria-label={title} data-reveal>
      <div className="grid grid-cols-12 gap-x-5 gap-y-3">
        <h2 className="h3 fade col-span-12 md:col-span-4">{title}</h2>
        <p className="fade col-span-12 max-w-[56ch] text-ash md:col-span-7 md:col-start-6" style={{ "--i": 1 } as React.CSSProperties}>
          {intro}
        </p>
      </div>
      <ol className="mt-8 border-t border-rule">
        {txs.map((t, i) => (
          <li key={t.hash} className="fade grid grid-cols-12 gap-x-5 gap-y-2 border-b border-rule py-6" style={{ "--i": i + 2 } as React.CSSProperties}>
            <span className="mono col-span-2 text-xs text-ash md:col-span-1">{String(i + 1).padStart(2, "0")}</span>
            <div className="col-span-10 md:col-span-5">
              <p className="text-bone">{t.step}</p>
              <p className="mt-1 text-sm leading-relaxed text-ash">{t.note}</p>
            </div>
            <a
              href={`${EXPLORER}/tx/${t.hash}`}
              target="_blank"
              rel="noreferrer"
              className="mono link col-span-10 col-start-3 self-start justify-self-start text-sm text-bone md:col-span-3 md:col-start-auto"
              aria-label={`${t.step}: transaction ${t.hash} on the explorer`}
            >
              {t.hash.slice(0, 10)}…{t.hash.slice(-6)} ↗
            </a>
            <div className="mono col-span-10 col-start-3 flex gap-4 text-xs text-ash md:col-span-3 md:col-start-auto md:flex-col md:items-end md:gap-1">
              <span>{t.gas ? `${t.gas} gas` : "—"}</span>
              <span className={t.sender === "Relayer" ? "text-copper" : ""}>sent by {t.sender.toLowerCase()}</span>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

export default function Testnet() {
  return (
    <>
      <PageHero kicker="Building in public · Chain 46630" lines={["Live on", <em key="t">Robinhood Chain testnet.</em>]} art="hero-testnet">
        <p>
          Real test stock tokens, shielded, swapped, traded in sealed batch auctions and spent with real zero-knowledge proofs. Every transaction is below. Check
          them yourself, or try it in the{" "}
          <a className="link text-bone hover:text-copper" href="https://app.shorproof.dev">
            testnet wallet
          </a>
          .
        </p>
      </PageHero>

      <div className="wrap pb-24">
        <section className="grid grid-cols-1 border-b border-rule md:grid-cols-3" aria-label="Key figures" data-reveal>
          {figures.map((f, i) => (
            <div key={f.v} className={`fade py-10 md:py-14 ${i > 0 ? "border-t border-rule md:border-l md:border-t-0 md:pl-8" : ""}`} style={{ "--i": i } as React.CSSProperties}>
              <p className="serif text-[clamp(3rem,2rem+3vw,5rem)] leading-none">{f.v}</p>
              <p className="mt-4 max-w-[34ch] text-sm leading-relaxed text-ash">{f.k}</p>
            </div>
          ))}
        </section>

        <section className="mt-20" aria-label="Contracts" data-reveal>
          <h2 className="h3 fade">Contracts</h2>
          <ul className="mt-8 border-t border-rule">
            {CONTRACTS.map((c, i) => (
              <li key={c.address} className="fade grid grid-cols-12 gap-x-5 gap-y-1 border-b border-rule py-5" style={{ "--i": i + 1 } as React.CSSProperties}>
                <span className="col-span-12 text-bone md:col-span-4">{c.name}</span>
                <a
                  className="mono link col-span-12 justify-self-start break-all text-sm text-ash hover:text-copper md:col-span-8"
                  href={`${EXPLORER}/address/${c.address}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {c.address} ↗
                </a>
              </li>
            ))}
          </ul>
        </section>

        <Run
          title="Sealed batch auctions"
          intro="Pool v3, 13 December 2026. Three orders in one 10-minute batch, one of them cancelled, then the public solver settled the batch at one price. Orders hide their side, size and limit; only the solver can open them, and it never learns whose they are. Every order, the cancel and the settlement went through relay.shorproof.dev."
          txs={TESTNET_TXS.filter((t) => t.run === "batch")}
        />
        <Run
          title="Batch orders in the wallet"
          intro="Pool v3, the same day, from the browser wallet: place a sealed order, then cancel it. Both proofs were made in the browser."
          txs={TESTNET_TXS.filter((t) => t.run === "batch-wallet")}
        />
        <Run
          title="Private swaps and an AI agent"
          intro="Pool v2, 9 December 2026. Shield test AMD, swap part of it for AMZN privately, give an AI agent a budget under a policy, let it trade, then take the rest back. Every step after the deposit was submitted by relay.shorproof.dev with a proof made on a laptop."
          txs={TESTNET_TXS.filter((t) => t.run === "swap")}
        />
        <Run
          title="Through the public relayer"
          intro="Pool v1. Shield one test AMD, withdraw part of it to a brand-new address, then spend the change note that only ever existed inside the pool. Both private spends were submitted by relay.shorproof.dev, so the depositor's wallet never appears in them."
          txs={TESTNET_TXS.filter((t) => t.run === "relayer")}
        />
        <Run
          title="In the wallet"
          intro="Pool v1, from the browser wallet: the proof is generated on the user's device and the private key never leaves it."
          txs={TESTNET_TXS.filter((t) => t.run === "wallet")}
        />

        <section className="mt-24 grid grid-cols-12 gap-x-5 gap-y-6" aria-label="Limitations" data-reveal>
          <h2 className="h3 fade col-span-12 md:col-span-4">What this version doesn&apos;t do yet</h2>
          <ul className="col-span-12 border-t border-rule md:col-span-8">
            {notYet.map((n, i) => (
              <li key={n} className="fade flex gap-5 border-b border-rule py-5 leading-relaxed text-bone/85" style={{ "--i": i + 1 } as React.CSSProperties}>
                <span className="mono pt-1 text-xs text-copper">{String(i + 1).padStart(2, "0")}</span>
                {n}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </>
  );
}
