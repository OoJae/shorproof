import Link from "next/link";
import { ScoreForm } from "@/components/ScoreForm";
import { SealStage } from "@/components/seal/SealStage";
import { Art } from "@/components/brand/Art";
import type { ArtName } from "@/lib/art";
import { EXPLORER, TESTNET_TXS } from "@/lib/testnet";
import { SHOR_ADDRESS } from "@/lib/site";
import { SHOR_CHART } from "@/lib/treasury";

const chapters = [
  {
    step: 1,
    n: "01",
    k: "Harvest now",
    title: ["Every private trade", "leaves a sealed note."],
    body: "Today's private trading protocols encrypt each note with elliptic-curve cryptography, then post the ciphertext on a public chain. It stays there forever, and anyone can save a copy today, for free.",
  },
  {
    step: 2,
    n: "02",
    k: "Decrypt later",
    title: ["Q-Day breaks", "the seal."],
    body: "Shor's algorithm solves the elliptic-curve problem those notes rely on. Once a large enough quantum computer exists, years of “private” history become readable at once. A ciphertext that's already public can't be re-encrypted.",
  },
  {
    step: 3,
    n: "03",
    k: "Shorproof",
    title: ["Sealed with lattices", "and hashes."],
    body: "Shorproof commits every note with a hash and seals it with X-Wing (ML-KEM-768 + X25519), a post-quantum hybrid. Spending takes a hash preimage, not an elliptic-curve signature. The archive holds nothing for Shor's algorithm to open.",
    footnote: true,
  },
];

type Status = "Live" | "Testnet" | "Next" | "Before mainnet";
const collection: { n: string; name: string; status: Status; body: string; href?: string; art: ArtName }[] = [
  {
    n: "01",
    name: "Q-Score",
    status: "Live",
    body: "Paste any wallet. See whether its public key is already exposed on-chain, and how much sits behind it.",
    href: "/#qscore",
    art: "p-qscore",
  },
  {
    n: "02",
    name: "Shielded pool",
    status: "Testnet",
    body: "Shield test stock tokens, spend them privately with zero-knowledge proofs, and unshield to a fresh address through a relayer.",
    href: "/testnet",
    art: "p-pool",
  },
  {
    n: "03",
    name: "Private swaps",
    status: "Next",
    body: "Swap stock tokens without leaving the pool. The output note is completed on-chain, so the trade never points back to you.",
    art: "p-swaps",
  },
  {
    n: "04",
    name: "Agent keys",
    status: "Next",
    body: "An MCP server lets AI agents trade privately with scoped, hash-based keys. Agents can trade. They can never withdraw.",
    art: "p-agents",
  },
  {
    n: "05",
    name: "The Shor Bounty",
    status: "Next",
    body: "Live canaries on-chain. Break secp256k1 or BN254, claim the bounty, and the exit hatch opens for everyone.",
    art: "p-bounty",
  },
  {
    n: "06",
    name: "Audits and mainnet",
    status: "Before mainnet",
    body: "Hash-based proofs in place of today's BN254 proofs, two independent audits, and per-asset deposit caps.",
    art: "p-mainnet",
  },
];

function Lines({ lines, start = 0 }: { lines: React.ReactNode[]; start?: number }) {
  return (
    <>
      {lines.map((l, i) => (
        <span key={i} className="line">
          <span style={{ "--i": start + i } as React.CSSProperties}>{l}</span>
        </span>
      ))}
    </>
  );
}

function StatusChip({ s }: { s: Status }) {
  const live = s === "Live" || s === "Testnet";
  return (
    <span
      className={`mono inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[0.6875rem] uppercase tracking-[0.14em] ${
        live ? "border-copper/60 text-copper" : "border-rule text-ash"
      }`}
    >
      {live && <span className="live-dot" aria-hidden />}
      {s}
    </span>
  );
}

export default function Home() {
  const ticker = TESTNET_TXS.map((t) => `${t.label} · ${t.hash.slice(0, 10)}…${t.hash.slice(-6)}${t.gas ? ` · ${t.gas} gas` : ""}`);

  return (
    <>
      <SealStage />

      {/* ---------- Hero: the thesis ---------- */}
      <section data-seal-step="0" className="intro relative z-10 flex min-h-[100svh] flex-col justify-end pb-8 pt-28 sm:pb-10">
        <div className="wrap">
          <div className="intro-fade mb-auto flex items-center justify-between gap-4" style={{ "--d": "0.1s" } as React.CSSProperties}>
            <p className="kicker hidden sm:block">Quantum-private trading</p>
            <Link href="/testnet" className="kicker group flex items-center gap-2 transition-colors hover:text-bone">
              <span className="live-dot" aria-hidden /> Live on testnet
              <span className="hidden transition-transform duration-300 group-hover:translate-x-1 sm:inline" aria-hidden>
                →
              </span>
            </Link>
          </div>
        </div>

        <div className="wrap mt-[27svh] md:mt-0">
          <h1 className="display max-w-[11ch]">
            <span className="line">
              <span style={{ "--d": "0.25s" } as React.CSSProperties}>Private trades</span>
            </span>
            <span className="line">
              <span style={{ "--d": "0.33s" } as React.CSSProperties}>that outlive</span>
            </span>
            <span className="line">
              <span style={{ "--d": "0.41s" } as React.CSSProperties}>
                <em className="text-copper">Q-Day.</em>
              </span>
            </span>
          </h1>

          <div className="mt-8 grid grid-cols-12 items-end gap-x-5 gap-y-8 sm:mt-10">
            <div className="intro-fade col-span-12 md:col-span-6 lg:col-span-4" style={{ "--d": "0.75s" } as React.CSSProperties}>
              <p className="lead text-bone/90">
                Shorproof is private trading for stock tokens and ETH on Robinhood Chain. Your notes are sealed with
                post-quantum encryption, built so what you trade today stays private after quantum computers arrive.
              </p>
              <div className="mt-7 flex flex-wrap gap-3">
                <a href="#qscore" className="btn btn-primary">
                  Check your wallet <span className="arrow" aria-hidden>→</span>
                </a>
                <Link href="/testnet" className="btn btn-ghost">
                  See it on testnet
                </Link>
              </div>
            </div>
            <ol
              className="intro-fade kicker col-span-12 hidden justify-end gap-8 md:col-span-6 md:flex lg:col-span-8"
              style={{ "--d": "1s" } as React.CSSProperties}
              aria-label="On this page"
            >
              {chapters.map((c) => (
                <li key={c.n}>
                  <span className="text-copper">{c.n}</span> {c.k}
                </li>
              ))}
            </ol>
          </div>
        </div>
      </section>

      {/* ---------- The story: the seal breaks, then re-forms ---------- */}
      {chapters.map((c) => (
        <section
          key={c.n}
          data-seal-step={c.step}
          aria-labelledby={`ch-${c.n}`}
          className="relative z-10 flex min-h-[130svh] items-end pb-[22svh] md:items-center md:pb-0"
        >
          {/* Scrim keeps copy legible over the strands on small screens. */}
          <div aria-hidden className="absolute inset-x-0 bottom-0 h-[70%] bg-gradient-to-t from-onyx via-onyx/85 to-transparent md:hidden" />
          <div className="wrap relative grid grid-cols-12 gap-x-5" data-reveal>
            <div className="col-span-12 md:col-span-7 lg:col-span-6">
              <p className="kicker fade" style={{ "--i": 0 } as React.CSSProperties}>
                <span className="text-copper">{c.n}</span> — {c.k}
              </p>
              <h2 id={`ch-${c.n}`} className="h2 mt-5">
                <Lines lines={c.title} />
              </h2>
              <p className="lead fade mt-7 max-w-[38ch] text-bone/85" style={{ "--i": 2 } as React.CSSProperties}>
                {c.body}
              </p>
              {c.footnote && (
                <p className="fade mt-6 max-w-[46ch] text-sm leading-relaxed text-ash" style={{ "--i": 3 } as React.CSSProperties}>
                  The zero-knowledge part of this claim is under independent review, and fund safety against a live
                  quantum attacker comes in a later phase.{" "}
                  <Link href="/claims" className="link text-bone">
                    Read exactly what v1 protects
                  </Link>
                </p>
              )}
            </div>
          </div>
        </section>
      ))}

      {/* ---------- Q-Score ---------- */}
      <section id="qscore" aria-labelledby="qscore-h" className="relative z-10 scroll-mt-16 border-t border-rule bg-onyx">
        <div className="wrap grid grid-cols-12 gap-x-5 gap-y-12 py-24 sm:py-32" data-reveal>
          <div className="col-span-12 lg:col-span-6">
            <p className="kicker fade">
              <span className="text-copper">04</span> — Q-Score
            </p>
            <h2 id="qscore-h" className="h2 mt-5">
              <Lines lines={["Is your wallet", <em key="s">Shorproof?</em>]} />
            </h2>
          </div>
          <div className="col-span-12 lg:col-span-6 lg:pt-10">
            <p className="lead fade max-w-[46ch] text-bone/85" style={{ "--i": 1 } as React.CSSProperties}>
              Every transaction you sign reveals your public key. Paste an address to see whether yours is already
              exposed, and how much value sits behind it on Robinhood Chain and Ethereum.
            </p>
            <div className="fade mt-10" style={{ "--i": 2 } as React.CSSProperties}>
              <ScoreForm />
            </div>
          </div>
        </div>
      </section>

      {/* ---------- Proof: live testnet ticker ---------- */}
      <section aria-label="Live testnet transactions" className="ticker relative z-10 overflow-hidden border-y border-rule bg-graphite py-5">
        <div className="ticker-track">
          {[0, 1].map((dup) => (
            <ul key={dup} aria-hidden={dup === 1 ? true : undefined} className={`flex shrink-0 items-center ${dup === 1 ? "ticker-dup" : ""}`}>
              {ticker.map((t, i) => (
                <li key={i} className="mono flex items-center whitespace-nowrap px-6 text-xs tracking-[0.08em] text-ash">
                  <a
                    href={`${EXPLORER}/tx/${TESTNET_TXS[i].hash}`}
                    target="_blank"
                    rel="noreferrer"
                    tabIndex={dup === 1 ? -1 : undefined}
                    className="transition-colors hover:text-bone"
                  >
                    {t}
                  </a>
                  <span className="ml-12 text-copper" aria-hidden>
                    ✦
                  </span>
                </li>
              ))}
            </ul>
          ))}
        </div>
      </section>

      {/* ---------- The collection ---------- */}
      <section aria-labelledby="collection-h" className="relative z-10 bg-onyx">
        <div className="wrap py-24 sm:py-32">
          <div className="grid grid-cols-12 gap-x-5 gap-y-6" data-reveal>
            <div className="col-span-12 lg:col-span-7">
              <p className="kicker fade">
                <span className="text-copper">05</span> — The collection
              </p>
              <h2 id="collection-h" className="h2 mt-5">
                <Lines lines={["What we're building,", <em key="r">and what's real today.</em>]} />
              </h2>
            </div>
            <p className="lead fade col-span-12 max-w-[40ch] self-end text-bone/80 lg:col-span-4 lg:col-start-9" style={{ "--i": 2 } as React.CSSProperties}>
              Every piece carries its real status. If it says Next, it isn&apos;t built yet.
            </p>
          </div>

          <ul className="mt-16 border-t border-rule sm:mt-20">
            {collection.map((c) => {
              const inner = (
                <div className="grid grid-cols-12 items-center gap-x-5 gap-y-3 py-7 sm:py-9">
                  <span className="mono col-span-2 text-xs text-ash sm:col-span-1">{c.n}</span>
                  <div className="col-span-10 flex items-center gap-5 sm:col-span-6 lg:col-span-5">
                    <Art
                      name={c.art}
                      className="h-12 w-12 shrink-0 transition-transform duration-[1200ms] ease-[cubic-bezier(0.16,1,0.3,1)] group-hover:rotate-[60deg] sm:h-16 sm:w-16"
                    />
                    <h3 className="h3 transition-transform duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] group-hover:translate-x-2">{c.name}</h3>
                  </div>
                  <p className="col-span-12 text-[0.9375rem] leading-relaxed text-ash sm:col-span-9 sm:col-start-2 lg:col-span-4 lg:col-start-auto">
                    {c.body}
                  </p>
                  <div className="col-span-12 flex items-center justify-between gap-3 sm:col-span-2 sm:col-start-11 sm:justify-end lg:col-span-2">
                    <StatusChip s={c.status} />
                    {c.href && (
                      <span className="text-bone transition-transform duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] group-hover:translate-x-1" aria-hidden>
                        →
                      </span>
                    )}
                  </div>
                </div>
              );
              return (
                <li key={c.n} className="border-b border-rule" data-reveal>
                  <div className="fade">
                    {c.href ? (
                      <Link href={c.href} className="group block focus-visible:outline-offset-[-2px]">
                        {inner}
                      </Link>
                    ) : (
                      <div className="group">{inner}</div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      </section>

      {/* ---------- Honest claims ---------- */}
      <section aria-labelledby="claims-h" className="relative z-10 border-t border-rule bg-onyx">
        <div className="wrap grid grid-cols-12 gap-x-5 gap-y-12 py-24 sm:py-32" data-reveal>
          <div className="col-span-12 lg:col-span-5">
            <p className="kicker fade">
              <span className="text-copper">06</span> — Honest claims
            </p>
            <h2 id="claims-h" className="h2 mt-5">
              <Lines lines={["We'd rather", <em key="u">undersell.</em>]} />
            </h2>
          </div>
          <div className="col-span-12 lg:col-span-6 lg:col-start-7">
            <dl className="fade border-t border-rule" style={{ "--i": 1 } as React.CSSProperties}>
              {[
                ["Past trades stay private after Q-Day", "Yes. Under independent review."],
                ["Funds safe against a live quantum attacker", "Not in v1. Proofs migrate before Q\u2011Day."],
                ["Spending needs an elliptic-curve signature", "No. Spending takes a hash preimage."],
              ].map(([q, a]) => (
                <div key={q} className="grid grid-cols-1 gap-1 border-b border-rule py-5 sm:grid-cols-2 sm:gap-6">
                  <dt className="text-bone">{q}</dt>
                  <dd className="mono text-sm text-ash">{a}</dd>
                </div>
              ))}
            </dl>
            <Link href="/claims" className="btn btn-ghost fade mt-10" style={{ "--i": 2 } as React.CSSProperties}>
              Read the claims matrix <span className="arrow" aria-hidden>→</span>
            </Link>
          </div>
        </div>
      </section>

      {SHOR_ADDRESS && (
        <section aria-labelledby="shor-h" className="relative z-10 border-t border-rule bg-onyx">
          <div className="wrap grid grid-cols-12 gap-x-5 gap-y-6 py-20">
            <div className="col-span-12 lg:col-span-5">
              <p className="kicker">$SHOR · Community token</p>
              <h2 id="shor-h" className="h3 mt-4">
                For the Merkle Men.
              </h2>
            </div>
            <div className="col-span-12 text-sm leading-relaxed text-ash lg:col-span-6 lg:col-start-7">
              <p className="mono break-all text-bone">{SHOR_ADDRESS}</p>
              <p className="mt-4">
                $SHOR is a community token for the Merkle Men. It gives no ownership, revenue, governance-over-security,
                or any other rights, and nothing here is a promise of value. Always verify the contract address.
                Imitations exist.
              </p>
              <div className="mt-8 flex flex-wrap gap-3">
                <Link href="/treasury" className="btn btn-ghost">
                  Fees and treasury <span className="arrow" aria-hidden>→</span>
                </Link>
                <a href={SHOR_CHART} target="_blank" rel="noopener noreferrer" className="btn btn-ghost">
                  Pool on DexScreener <span className="arrow" aria-hidden>↗</span>
                </a>
              </div>
            </div>
          </div>
        </section>
      )}

    </>
  );
}
