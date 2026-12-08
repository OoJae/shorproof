import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { formatUsd, shareText, shortAddress, xIntentUrl } from "@shorproof/qscore";
import { getScore, resolveTarget } from "@/lib/score-cache";
import { ScoreForm } from "@/components/ScoreForm";
import { Art } from "@/components/brand/Art";
import { Stamp } from "@/components/brand/Stamp";
import { SITE_URL, X_HANDLE } from "@/lib/site";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ address: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { address } = await params;
  const title = `Is ${shortAddress(decodeURIComponent(address))} Shorproof?`;
  // Shareable, but kept out of search indexes: these pages are about individual wallets.
  // `twitter` replaces the layout's object rather than merging, so restate the large card here.
  return {
    title,
    openGraph: { title },
    twitter: { card: "summary_large_image", site: `@${X_HANDLE}`, title },
    robots: { index: false, follow: true },
  };
}

// Near-monochrome: copper only for an exposed key.
const tone = {
  danger: { color: "#D9773F", text: "text-copper" },
  warn: { color: "#EDE8DF", text: "text-bone" },
  neutral: { color: "#9A948A", text: "text-ash" },
} as const;

const stampText = {
  exposed: "Key exposed",
  "not-observed": "Key not observed",
  contract: "Contract account",
  keyless: "Keyless address",
} as const;

export default async function ScorePage({ params }: Props) {
  const { address: raw } = await params;
  const resolved = await resolveTarget(raw);
  if (!resolved) notFound();
  // Canonicalize ENS → address so share links and OG images are stable.
  if (resolved.toLowerCase() !== decodeURIComponent(raw).toLowerCase()) redirect(`/score/${resolved}`);

  const r = await getScore(resolved);
  const shareUrl = `${SITE_URL}/score/${r.address}`;
  const intent = xIntentUrl(shareText(r, X_HANDLE), shareUrl);
  const t = tone[r.verdict.tone];
  const [head, sub] = r.verdict.headline.split(" — ");
  const checked = new Date(r.checkedAt);

  return (
    <div className="wrap pb-24 pt-28 sm:pt-32">
      <Link href="/#qscore" className="kicker group inline-flex items-center gap-2 transition-colors hover:text-bone">
        <span className="transition-transform duration-300 group-hover:-translate-x-1" aria-hidden>
          ←
        </span>
        Q-Score
      </Link>

      {/* The verdict, set like a certificate. */}
      <article className="intro relative mt-6 overflow-hidden rounded-[1.75rem] border border-rule bg-graphite">
        <Art
          name={`cert-${r.verdict.tone}`}
          className="pointer-events-none absolute -right-[30%] -top-[30%] h-[120%] w-auto max-w-none opacity-[0.16] sm:-right-[12%]"
        />
        <div className="relative grid grid-cols-12 gap-x-5 gap-y-8 p-6 sm:p-10 lg:p-14">
          <div className="col-span-12 flex flex-wrap items-baseline justify-between gap-3 border-b border-rule pb-5 lg:col-span-12">
            <p className="kicker">Q-Score certificate</p>
            <p className="kicker">
              No. <span className="normal-case text-bone">{shortAddress(r.address)}</span> · {checked.toISOString().slice(0, 10)}
            </p>
          </div>

          <div className="col-span-12 lg:col-span-8">
            <h1 className="h2">
              <span className="line">
                <span style={{ "--d": "0.1s" } as React.CSSProperties}>{head}.</span>
              </span>
              {sub && (
                <span className="line">
                  <span style={{ "--d": "0.18s" } as React.CSSProperties}>
                    <em className={t.text}>{sub.charAt(0).toUpperCase() + sub.slice(1)}.</em>
                  </span>
                </span>
              )}
            </h1>
            <p className="intro-fade lead mt-6 max-w-[56ch] text-bone/85" style={{ "--d": "0.35s" } as React.CSSProperties}>
              {r.verdict.detail}
            </p>
            <p className="intro-fade mono mt-6 break-all text-sm text-ash" style={{ "--d": "0.4s" } as React.CSSProperties}>
              {r.address}
            </p>
            <div className="intro-fade mt-8 flex flex-wrap gap-3" style={{ "--d": "0.5s" } as React.CSSProperties}>
              <a href={intent} target="_blank" rel="noreferrer" className="btn btn-primary">
                Share on X <span className="arrow" aria-hidden>↗</span>
              </a>
              <a href="#check" className="btn btn-ghost">
                Check another wallet
              </a>
            </div>
          </div>

          <div className="col-span-12 flex items-start justify-start lg:col-span-4 lg:justify-end">
            <Stamp id="verdict" text={stampText[r.status]} color={t.color} className="stamp-in h-36 w-36 sm:h-44 sm:w-44" />
          </div>
        </div>
      </article>

      <div className="mt-6 grid grid-cols-12 gap-6">
        <section className="col-span-12 rounded-[1.75rem] border border-rule p-6 sm:p-8 lg:col-span-8" aria-labelledby="holdings-h" data-reveal>
          <div className="fade flex flex-wrap items-baseline justify-between gap-3">
            <h2 id="holdings-h" className="kicker">
              Holdings behind this key
            </h2>
            <p className="serif text-4xl">{formatUsd(r.totalUsd)}</p>
          </div>
          {r.holdings.length === 0 ? (
            <p className="fade mt-6 text-sm text-ash">No ETH, USDG, WETH or Robinhood Chain stock tokens found.</p>
          ) : (
            <div className="fade mt-6 overflow-x-auto" style={{ "--i": 1 } as React.CSSProperties}>
              <table className="w-full min-w-[22rem] text-sm">
                <thead className="text-left">
                  <tr className="border-b border-rule">
                    <th className="kicker pb-3 font-normal">Asset</th>
                    <th className="kicker pb-3 font-normal">Chain</th>
                    <th className="kicker pb-3 text-right font-normal">Amount</th>
                    <th className="kicker pb-3 text-right font-normal">USD</th>
                  </tr>
                </thead>
                <tbody className="mono">
                  {r.holdings.slice(0, 25).map((h, i) => (
                    <tr key={i} className="border-b border-rule/70">
                      <td className="py-3 text-bone">{h.symbol}</td>
                      <td className="py-3 text-ash">{h.chain}</td>
                      <td className="py-3 text-right">{Number(h.amount).toLocaleString("en-US", { maximumFractionDigits: 4 })}</td>
                      <td className="py-3 text-right">{h.usd == null ? <span className="text-ash">n/a</span> : formatUsd(h.usd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {r.unpriced > 0 && (
            <p className="mt-4 text-xs text-ash">
              {r.unpriced} holding{r.unpriced > 1 ? "s have" : " has"} no fresh Chainlink feed on Robinhood Chain and
              {r.unpriced > 1 ? " aren't" : " isn't"} counted in the total.
            </p>
          )}
        </section>

        <section className="col-span-12 rounded-[1.75rem] border border-rule p-6 sm:p-8 lg:col-span-4" aria-labelledby="nonce-h" data-reveal>
          <h2 id="nonce-h" className="kicker fade">
            Where the key shows up
          </h2>
          <ul className="fade mt-6 space-y-3" style={{ "--i": 1 } as React.CSSProperties}>
            {r.nonces.map((n) => (
              <li key={n.name} className="mono flex justify-between border-b border-rule/70 pb-3 text-sm">
                <span className="text-ash">{n.name}</span>
                <span className={n.nonce == null ? "text-ash" : n.nonce > 0 ? "text-copper" : "text-bone"}>
                  {n.nonce == null ? "unavailable" : n.nonce > 0 ? `${n.nonce.toLocaleString()} tx` : "0 tx"}
                </span>
              </li>
            ))}
          </ul>
          <p className="fade mt-5 text-xs leading-relaxed text-ash" style={{ "--i": 2 } as React.CSSProperties}>
            Every transaction a wallet signs reveals its public key. Zero transactions doesn&apos;t make a key safe:
            off-chain signatures can reveal it too.
          </p>
        </section>
      </div>

      <section id="check" className="mt-6 scroll-mt-24 grid grid-cols-12 gap-x-5 gap-y-8 rounded-[1.75rem] border border-rule p-6 sm:p-10" aria-labelledby="fix-h" data-reveal>
        <div className="col-span-12 lg:col-span-5">
          <h2 id="fix-h" className="h3 fade">
            What would make it <em>Shorproof?</em>
          </h2>
          <p className="fade mt-4 leading-relaxed text-ash" style={{ "--i": 1 } as React.CSSProperties}>
            Moving funds to a fresh address doesn&apos;t fix it: that address&apos;s key is exposed the first time you
            use it. Shorproof keeps balances in shielded notes, spent with hash-based keys and sealed with post-quantum
            encryption, so your trading history stays private after Q-Day. We&apos;re building it in public now.
          </p>
        </div>
        <div className="fade col-span-12 lg:col-span-6 lg:col-start-7" style={{ "--i": 2 } as React.CSSProperties}>
          <ScoreForm size="sm" />
        </div>
      </section>

      <p className="mt-8 max-w-[80ch] text-xs leading-relaxed text-ash">
        Checked {checked.toUTCString()}. Prices come from Chainlink feeds on Robinhood Chain (equities at their last close
        while markets are shut), and stock-token amounts are share-adjusted (balanceOfUI). The token list is
        Robinhood&apos;s asset registry, with each address verified on-chain.
      </p>
    </div>
  );
}
