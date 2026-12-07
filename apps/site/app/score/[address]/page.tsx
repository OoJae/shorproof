import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { formatUsd, shareText, shortAddress, xIntentUrl } from "@shorproof/qscore";
import { getScore, resolveTarget } from "@/lib/score-cache";
import { ScoreForm } from "@/components/ScoreForm";
import { SITE_URL, X_HANDLE } from "@/lib/site";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ address: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { address } = await params;
  const title = `Is ${shortAddress(decodeURIComponent(address))} Shorproof?`;
  return { title, openGraph: { title }, twitter: { title } };
}

const toneClass = {
  danger: "border-danger/60 text-danger",
  warn: "border-signal/60 text-signal",
  neutral: "border-lattice/60 text-lattice",
} as const;

const badge = {
  exposed: "KEY EXPOSED",
  "not-observed": "KEY NOT OBSERVED",
  contract: "CONTRACT ACCOUNT",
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

  return (
    <div className="mx-auto max-w-5xl px-5 py-14">
      <Link href="/" className="text-sm text-mute hover:text-ink">← Shorproof</Link>

      <div className={`mt-6 rounded-3xl border-2 bg-panel p-8 ${toneClass[r.verdict.tone]}`}>
        <p className="font-mono text-xs tracking-[0.3em]">{badge[r.status]}</p>
        <h1 className="mt-4 text-3xl font-bold leading-tight text-ink sm:text-4xl">{r.verdict.headline}</h1>
        <p className="mt-3 max-w-3xl text-mute">{r.verdict.detail}</p>
        <p className="mt-5 break-all font-mono text-sm text-ink/80">{r.address}</p>
        <div className="mt-6 flex flex-wrap gap-3">
          <a
            href={intent}
            target="_blank"
            rel="noreferrer"
            className="rounded-xl bg-ink px-5 py-3 text-sm font-semibold text-void hover:brightness-90"
          >
            Share on X
          </a>
          <Link href="/#qscore" className="rounded-xl border border-line px-5 py-3 text-sm text-ink hover:border-lattice">
            Check another wallet
          </Link>
        </div>
      </div>

      <div className="mt-8 grid gap-6 md:grid-cols-3">
        <div className="rounded-2xl border border-line bg-panel p-6 md:col-span-2">
          <div className="flex items-baseline justify-between">
            <h2 className="font-semibold">Holdings behind this key</h2>
            <p className="font-mono text-lg">{formatUsd(r.totalUsd)}</p>
          </div>
          {r.holdings.length === 0 ? (
            <p className="mt-4 text-sm text-mute">No ETH, USDG, WETH or Robinhood stock tokens found.</p>
          ) : (
            <table className="mt-4 w-full text-sm">
              <thead className="text-left text-xs text-mute">
                <tr>
                  <th className="pb-2 font-normal">Asset</th>
                  <th className="pb-2 font-normal">Chain</th>
                  <th className="pb-2 text-right font-normal">Amount</th>
                  <th className="pb-2 text-right font-normal">USD</th>
                </tr>
              </thead>
              <tbody className="font-mono">
                {r.holdings.slice(0, 25).map((h, i) => (
                  <tr key={i} className="border-t border-line/60">
                    <td className="py-2">{h.symbol}</td>
                    <td className="py-2 text-mute">{h.chain}</td>
                    <td className="py-2 text-right">{Number(h.amount).toLocaleString("en-US", { maximumFractionDigits: 4 })}</td>
                    <td className="py-2 text-right">{h.usd == null ? <span className="text-mute">n/a</span> : formatUsd(h.usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {r.unpriced > 0 && (
            <p className="mt-3 text-xs text-mute">
              {r.unpriced} holding{r.unpriced > 1 ? "s" : ""} have no fresh Chainlink feed on Robinhood Chain and aren&apos;t counted in the total.
            </p>
          )}
        </div>

        <div className="rounded-2xl border border-line bg-panel p-6">
          <h2 className="font-semibold">Where the key shows up</h2>
          <ul className="mt-4 space-y-2 font-mono text-sm">
            {r.nonces.map((n) => (
              <li key={n.name} className="flex justify-between">
                <span className="text-mute">{n.name}</span>
                <span className={n.nonce == null ? "text-mute" : n.nonce > 0 ? "text-danger" : "text-ink"}>
                  {n.nonce == null ? "unavailable" : n.nonce > 0 ? `${n.nonce.toLocaleString()} tx` : "0 tx"}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-4 text-xs leading-relaxed text-mute">
            Every transaction a wallet signs reveals its public key. Zero transactions doesn&apos;t make a key safe: off-chain
            signatures can reveal it too.
          </p>
        </div>
      </div>

      <div className="mt-10 rounded-2xl border border-line bg-panel p-6">
        <h2 className="font-semibold">What would make it Shorproof?</h2>
        <p className="mt-2 text-sm text-mute">
          Moving funds to a fresh address doesn&apos;t fix it. That address&apos;s key gets exposed the first time you use it.
          Shorproof keeps balances in shielded notes. They&apos;re spent with hash-based keys and encrypted with post-quantum
          cryptography, so your trading history stays private even after Q-Day. We&apos;re building it in public now.
        </p>
        <div className="mt-5">
          <ScoreForm size="sm" />
        </div>
      </div>

      <p className="mt-6 text-xs text-mute">
        Checked {new Date(r.checkedAt).toUTCString()}. Prices come from Chainlink feeds on Robinhood Chain (equities at their last close while markets are shut), and stock-token
        amounts are share-adjusted (balanceOfUI). The token list is Robinhood&apos;s asset registry, with each address
        verified on-chain.
      </p>
    </div>
  );
}
