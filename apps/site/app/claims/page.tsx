import type { Metadata } from "next";
import { PageHero } from "@/components/ui/PageHero";

export const metadata: Metadata = {
  title: "Honest claims",
  description: "Exactly what Shorproof v1 does and does not protect against a quantum adversary.",
};

type S = "yes" | "review" | "no";
const rows: { prop: string; v1: string; later: string; s: S }[] = [
  {
    prop: "Past trades stay confidential after Q-Day",
    v1: "Yes, pending review. Notes are committed with hashes, self-notes use hash-based encryption, and notes sent to others are sealed with X-Wing (ML-KEM-768 + X25519). Proofs use the zero-knowledge variant of UltraHonk, which hides inputs through random masking.",
    later: "Yes",
    s: "review",
  },
  {
    prop: "Funds safe against a live quantum attacker",
    v1: "No. v1 proof soundness relies on BN254. On 6 December 2026 the Ethereum Foundation said BN254 should be treated as insecure, even against non-quantum attackers. v1 runs on testnet only, and we won't open a mainnet pool on BN254 proofs. Testnet mitigations: deposit caps, withdrawal rate limits, canaries and a hash-based exit hatch.",
    later: "Yes, with hash-based proofs verified on-chain. Required before any mainnet pool.",
    s: "no",
  },
  {
    prop: "Spend authorization",
    v1: "Hash-based: spending takes a hash preimage. There's no ECDSA inside the pool.",
    later: "Hash-based",
    s: "yes",
  },
  {
    prop: "Admin and timelock keys",
    v1: "secp256k1, so vulnerable. They sit behind long timelocks and can only restrict, never seize.",
    later: "Hash-based signatures (WOTS+ / XMSS)",
    s: "no",
  },
  {
    prop: "Things outside our control",
    v1: "The chain's own keys, the stock-token issuer's admin keys (which can freeze or pause tokens), and your own wallet when you deposit or withdraw.",
    later: "Same. We disclose them.",
    s: "no",
  },
];

const label: Record<S, string> = { yes: "Protected", review: "Under review", no: "Not in v1" };

function Marker({ s }: { s: S }) {
  return (
    <span className="mono inline-flex items-center gap-2 text-[0.6875rem] uppercase tracking-[0.14em] text-ash">
      <span
        aria-hidden
        className={`inline-block h-2.5 w-2.5 rounded-full ${
          s === "yes" ? "bg-bone" : s === "review" ? "border border-copper bg-[linear-gradient(90deg,var(--color-copper)_50%,transparent_50%)]" : "border border-copper"
        }`}
      />
      {label[s]}
    </span>
  );
}

export default function Claims() {
  return (
    <>
      <PageHero kicker="Honest claims matrix" lines={["What “Shorproof”", <em key="e">means, exactly.</em>]} art="hero-claims">
        <p>
          Quantum marketing is full of overclaims, and cryptographers will catch every one of them. Here&apos;s precisely
          what v1 protects, what it doesn&apos;t, and what changes later.
        </p>
      </PageHero>

      <section className="wrap py-16 sm:py-24" aria-label="Claims">
        <div className="hidden grid-cols-12 gap-x-5 border-b border-rule pb-4 md:grid">
          <p className="kicker col-span-4">Property</p>
          <p className="kicker col-span-5">v1, now</p>
          <p className="kicker col-span-3">After phase 3</p>
        </div>
        <ul>
          {rows.map((r) => (
            <li key={r.prop} className="grid grid-cols-12 gap-x-5 gap-y-4 border-b border-rule py-10" data-reveal>
              <div className="fade col-span-12 md:col-span-4">
                <Marker s={r.s} />
                <h2 className="h3 mt-4 max-w-[16ch]">{r.prop}</h2>
              </div>
              <div className="fade col-span-12 md:col-span-5" style={{ "--i": 1 } as React.CSSProperties}>
                <p className="kicker mb-2 md:hidden">v1, now</p>
                <p className="leading-relaxed text-bone/85">{r.v1}</p>
              </div>
              <div className="fade col-span-12 md:col-span-3" style={{ "--i": 2 } as React.CSSProperties}>
                <p className="kicker mb-2 md:hidden">After phase 3</p>
                <p className="leading-relaxed text-ash">{r.later}</p>
              </div>
            </li>
          ))}
        </ul>

        <figure className="mt-20 grid grid-cols-12 gap-x-5 gap-y-6" data-reveal>
          <p className="kicker fade col-span-12 md:col-span-3">On the zero-knowledge claim</p>
          <blockquote className="fade col-span-12 md:col-span-9" style={{ "--i": 1 } as React.CSSProperties}>
            <p className="serif text-[clamp(1.5rem,1.1rem+1.6vw,2.5rem)] leading-[1.2]">
              “v1 uses the zero-knowledge variant of UltraHonk, whose hiding comes from random masking rather than a
              hardness assumption. Under the scheme&apos;s analysis (under independent review), recorded proofs reveal
              nothing about private inputs, even to a quantum adversary. Soundness depends on BN254, which the Ethereum
              Foundation now treats as insecure even against classical attackers, so v1 runs on testnet only.”
            </p>
            <figcaption className="mt-8 max-w-[56ch] text-ash">
              If you&apos;re a cryptographer and you disagree, we want to hear it. Tell us publicly. We&apos;ll update this
              page and credit you.
            </figcaption>
          </blockquote>
        </figure>
      </section>
    </>
  );
}
