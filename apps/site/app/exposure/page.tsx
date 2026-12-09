import type { Metadata } from "next";
import Link from "next/link";
import { PageHero } from "@/components/ui/PageHero";
import { EXPOSURE as E, day, int, pct, usd } from "@/lib/exposure";
import { X_HANDLE } from "@/lib/site";

const title = "Quantum Exposure Report";
const description = `${pct(E.exposedShare)} of the stock-token value held by wallets on Robinhood Chain sits behind a public key that is already on-chain. Method, coverage and per-token numbers.`;

// `twitter` replaces the layout's object rather than merging, so restate the large card here.
export const metadata: Metadata = {
  title,
  description,
  openGraph: { title, description },
  twitter: { card: "summary_large_image", site: `@${X_HANDLE}`, title, description },
};

const REPO = "https://github.com/OoJae/shorproof/tree/main/packages/qscore/scripts";

const figures = [
  { v: pct(E.exposedShare), k: "of the stock-token value held by wallets sits behind a public key that has already signed a transaction." },
  { v: usd(E.byStatus.exposed.usd), k: `behind exposed keys, out of ${usd(E.eoaUsd)} held by wallets (EOAs).` },
  { v: int(E.byStatus.exposed.holders), k: `wallets with at least $${E.minUsd} of stock tokens and an exposed key, out of ${int(E.byStatus.exposed.holders + E.byStatus.notObserved.holders)}.` },
];

const caveats = [
  "“Exposed” doesn’t mean at risk today. Turning a public key into a private key needs a large, error-corrected quantum computer running Shor’s algorithm, and none exists yet. The report measures how much is exposed on the day one does.",
  "“No transaction observed” doesn’t mean safe. We only check for sent transactions on four chains. Off-chain signatures (logins, permits, messages) and other chains can reveal a key too.",
  "Contracts are left out of the headline. Their safety depends on whoever controls or can withdraw from them (pool liquidity providers, vault depositors, admins), which this report doesn’t trace.",
  "Prices are the last Chainlink update on Robinhood Chain, which may be the previous market close. Balances are adjusted for share splits.",
  "Shorproof doesn’t fix exposed keys. That takes post-quantum signatures in wallets and chains. What we build is private trading whose history stays confidential after Q-Day.",
];

function Table({ head, rows }: { head: string[]; rows: (string | number)[][] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[34rem] border-collapse text-left">
        <thead>
          <tr className="border-b border-rule">
            {head.map((h, i) => (
              <th key={h} className={`kicker pb-4 font-normal ${i > 0 ? "text-right" : ""}`}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={String(r[0])} className="border-b border-rule">
              {r.map((c, i) => (
                <td key={i} className={`py-4 ${i > 0 ? "mono text-right text-sm text-bone/85" : "text-bone"}`}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Section({ title, intro, children }: { title: string; intro?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="mt-20 grid grid-cols-12 gap-x-5 gap-y-6" aria-label={title} data-reveal>
      <div className="fade col-span-12 md:col-span-4">
        <h2 className="h3 max-w-[14ch]">{title}</h2>
        {intro && <p className="mt-4 max-w-[34ch] text-sm leading-relaxed text-ash">{intro}</p>}
      </div>
      <div className="fade col-span-12 md:col-span-8" style={{ "--i": 1 } as React.CSSProperties}>
        {children}
      </div>
    </section>
  );
}

export default function ExposureReport() {
  const b = E.byStatus;
  const found = E.foundUsd || 1;
  return (
    <>
      <PageHero kicker={`Robinhood Chain mainnet · ${day(E.generatedAt)}`} lines={["Quantum", <em key="e">Exposure Report.</em>]} art="hero-exposure">
        <p>
          How much tokenized stock on Robinhood Chain sits in wallets whose public key is already on-chain. Any wallet that
          has sent a transaction has revealed its key, and Shor&apos;s algorithm, on a large enough quantum computer, turns that key into the private key.
        </p>
      </PageHero>

      <div className="wrap pb-24">
        <section className="grid grid-cols-1 border-b border-rule md:grid-cols-3" aria-label="Headline figures" data-reveal>
          {figures.map((f, i) => (
            <div key={f.k} className={`fade py-10 md:py-14 ${i > 0 ? "border-t border-rule md:border-l md:border-t-0 md:pl-8" : ""}`} style={{ "--i": i } as React.CSSProperties}>
              <p className="serif text-[clamp(3rem,2rem+3vw,5rem)] leading-none">{f.v}</p>
              <p className="mt-4 max-w-[34ch] text-sm leading-relaxed text-ash">{f.k}</p>
            </div>
          ))}
        </section>

        <Section title="Who holds it" intro={`Every holder with at least $${E.minUsd} of priced stock tokens, by account type.`}>
          <Table
            head={["", "Holders", "Value", "Share"]}
            rows={[
              ["Wallet, key exposed", int(b.exposed.holders), usd(b.exposed.usd), pct(b.exposed.usd / found)],
              ["Wallet, no transaction observed", int(b.notObserved.holders), usd(b.notObserved.usd), pct(b.notObserved.usd / found)],
              ["Contracts (left out)", int(b.contract.holders), usd(b.contract.usd), pct(b.contract.usd / found)],
              ["Burn and system addresses (left out)", int(b.keyless.holders), usd(b.keyless.usd), pct(b.keyless.usd / found)],
            ]}
          />
        </Section>

        <Section
          title="Where keys were exposed"
          intro="The first chain where we found a sent transaction. We check Robinhood Chain first, then Ethereum, Arbitrum One and Base, and stop at the first hit."
        >
          <Table
            head={["", "Wallets", "Value"]}
            rows={E.firstSeenOn.map((s) => [s.chain, int(s.holders), usd(s.usd)])}
          />
        </Section>

        <Section title="By token" intro="The tokens with the most value behind exposed keys. Wallets only; contract holdings shown for scale.">
          <Table
            head={["Token", "Exposed", "In wallets", "Exposed share", "In contracts"]}
            rows={E.tokens.map((t) => [t.symbol, usd(t.exposed), usd(t.eoa), t.eoa > 0 ? pct(t.exposed / t.eoa) : "–", usd(t.contract)])}
          />
        </Section>

        <Section title="Method">
          <ul className="border-t border-rule">
            {[
              `Holders: every address in a Transfer of a priced stock token between block ${int(E.scan.fromBlock)} (${day(E.scan.fromTime)}) and block ${int(E.scan.toBlock)} (${day(E.scan.toTime)}), read from the chain's public RPC. That's ${int(E.scan.transfers)} transfers, scanned back from the newest block until the holders found accounted for at least 99% of every priced token's supply.`,
              `Coverage: the holders found hold ${pct(E.coverage.valueWeighted)} of the priced supply by value (lowest single token ${pct(E.coverage.minToken)}, median ${pct(E.coverage.medianToken)}). ${E.pricedTokens} of ${E.totalTokens} stock tokens have a live Chainlink feed on Robinhood Chain; the rest are left out.`,
              "Balances: read on-chain for every holder found, adjusted for share splits, and priced with Robinhood Chain's Chainlink feeds (feeds older than four days are ignored).",
              "Exposed: a wallet (EOA, including EIP-7702 accounts) whose transaction count is above zero on Robinhood Chain, Ethereum, Arbitrum One or Base. Every signed transaction lets anyone recover the wallet's secp256k1 public key.",
              "Contracts and burn or system addresses are counted but left out of the headline share.",
              "No individual wallet is named here or in the published data.",
            ].map((m, i) => (
              <li key={i} className="flex gap-5 border-b border-rule py-5 leading-relaxed text-bone/85">
                <span className="mono pt-1 text-xs text-copper">{String(i + 1).padStart(2, "0")}</span>
                {m}
              </li>
            ))}
          </ul>
          <p className="mt-6 text-sm leading-relaxed text-ash">
            The scripts are open source:{" "}
            <a className="link text-bone hover:text-copper" href={REPO} target="_blank" rel="noreferrer">
              packages/qscore/scripts ↗
            </a>
            . Run them yourself and tell us if your numbers differ.
          </p>
        </Section>

        <Section title="What this doesn’t say">
          <ul className="border-t border-rule">
            {caveats.map((c, i) => (
              <li key={c} className="flex gap-5 border-b border-rule py-5 leading-relaxed text-bone/85">
                <span className="mono pt-1 text-xs text-copper">{String(i + 1).padStart(2, "0")}</span>
                {c}
              </li>
            ))}
          </ul>
        </Section>

        <section className="mt-24 border-t border-rule pt-12" aria-label="Check a wallet" data-reveal>
          <p className="fade serif max-w-[24ch] text-[clamp(1.75rem,1.2rem+2vw,3rem)] leading-[1.1]">
            One wallet at a time: <em>is yours Shorproof?</em>
          </p>
          <Link href="/#qscore" className="btn btn-primary fade mt-8 inline-flex" style={{ "--i": 1 } as React.CSSProperties}>
            Check it with Q-Score
          </Link>
        </section>
      </div>
    </>
  );
}
