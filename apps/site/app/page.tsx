import Link from "next/link";
import { ScoreForm } from "@/components/ScoreForm";
import { SHOR_ADDRESS, X_HANDLE } from "@/lib/site";

const steps = [
  {
    k: "01",
    t: "Your “private” trade is encrypted",
    d: "Today's on-chain privacy protocols encrypt your notes with elliptic-curve Diffie-Hellman, then store the ciphertext on-chain forever.",
  },
  {
    k: "02",
    t: "Someone saves it",
    d: "Blockchains are public archives. Anyone can download every ciphertext ever posted, for free, today. That's “harvest now”.",
  },
  {
    k: "03",
    t: "Q-Day opens the archive",
    d: "Shor's algorithm breaks elliptic curves. A large enough quantum computer turns years of “private” history public, retroactively. That's “decrypt later”.",
  },
];

const pillars = [
  {
    t: "Lattice-encrypted notes",
    d: "Payloads sent to others use X-Wing (ML-KEM-768 + X25519), the hybrid post-quantum KEM. Notes to yourself use hash-based encryption. No elliptic-curve Diffie-Hellman is used for notes.",
  },
  {
    t: "Hash-based spend keys",
    d: "Spending is authorized by knowing a hash preimage, not an ECDSA signature. Hash functions hold up against Shor's algorithm.",
  },
  {
    t: "A migration path, not a promise",
    d: "v1 proofs use BN254 (fast, browser-provable). An upgradeable verifier, quantum canaries, and a hash-based exit hatch carry funds to STARK proofs before Q-Day.",
  },
  {
    t: "Private by default for AI agents",
    d: "An MCP server lets AI agents trade privately with scoped session keys. They can trade, but never withdraw, and their strategy stays private so it can't be copied.",
  },
];

export default function Home() {
  return (
    <>
      <section className="lattice-bg border-b border-line/60">
        <div className="mx-auto max-w-6xl px-5 pb-24 pt-20 sm:pt-28">
          <p className="font-mono text-xs tracking-[0.35em] text-lattice">QUANTUM-PRIVATE TRADING · ROBINHOOD CHAIN</p>
          <h1 className="mt-6 max-w-4xl text-balance text-4xl font-bold leading-[1.05] tracking-tight sm:text-6xl">
            Every “private” trade on-chain is a time capsule.{" "}
            <span className="text-lattice">Q-Day opens it.</span>
          </h1>
          <p className="mt-6 max-w-2xl text-lg text-mute">
            Shorproof is private trading for stock tokens and ETH, with encryption built to outlive quantum computers. We&apos;re
            building it in public. Start by checking how exposed your wallet already is.
          </p>
          <div id="qscore" className="mt-10 max-w-2xl scroll-mt-24">
            <ScoreForm />
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-6xl px-5 py-20">
        <p className="font-mono text-xs tracking-[0.3em] text-signal">HARVEST NOW · DECRYPT LATER</p>
        <h2 className="mt-3 text-3xl font-bold">Privacy with an expiry date</h2>
        <div className="mt-10 grid gap-5 md:grid-cols-3">
          {steps.map((s) => (
            <div key={s.k} className="rounded-2xl border border-line bg-panel p-6">
              <p className="font-mono text-sm text-lattice">{s.k}</p>
              <h3 className="mt-3 text-lg font-semibold">{s.t}</h3>
              <p className="mt-2 text-sm leading-relaxed text-mute">{s.d}</p>
            </div>
          ))}
        </div>
        <p className="mt-6 max-w-3xl text-sm text-mute">
          This isn&apos;t a 2030 problem. The data being harvested is being written <em>today</em>. Signatures can be
          migrated later, but ciphertext that&apos;s already public can&apos;t be taken back.
        </p>
      </section>

      <section className="border-y border-line/60 bg-panel/40">
        <div className="mx-auto max-w-6xl px-5 py-20">
          <p className="font-mono text-xs tracking-[0.3em] text-lattice">HOW SHORPROOF IS DIFFERENT</p>
          <h2 className="mt-3 text-3xl font-bold">Hide in the lattice</h2>
          <div className="mt-10 grid gap-5 md:grid-cols-2">
            {pillars.map((p) => (
              <div key={p.t} className="rounded-2xl border border-line bg-void p-6">
                <h3 className="text-lg font-semibold">{p.t}</h3>
                <p className="mt-2 text-sm leading-relaxed text-mute">{p.d}</p>
              </div>
            ))}
          </div>
          <p className="mt-8 text-sm text-mute">
            We publish exactly what is and isn&apos;t quantum-safe in v1.{" "}
            <Link href="/claims" className="text-lattice underline-offset-4 hover:underline">
              Read the honest claims matrix →
            </Link>
          </p>
        </div>
      </section>

      <section className="mx-auto max-w-6xl px-5 py-20">
        <p className="font-mono text-xs tracking-[0.3em] text-signal">ROADMAP · BUILT IN PUBLIC</p>
        <h2 className="mt-3 text-3xl font-bold">Shipping in the open</h2>
        <ol className="mt-8 space-y-4 text-sm">
          {[
            ["Now", "Q-Score: see whether your wallet's key is already exposed, and how much sits behind it."],
            ["Next", "Testnet: shield, private transfers and unshield, with lattice-encrypted notes."],
            ["Then", "Private swaps for stock tokens, the Shor Bounty (live quantum canaries), and the Q-Day exit hatch."],
            ["Then", "AI agent MCP: scoped, hash-based session keys. Agents can trade, never withdraw."],
            ["Before mainnet", "Two independent audits, TVL caps, and a published BN254 sunset date."],
          ].map(([when, what], i) => (
            <li key={i} className="flex gap-4 rounded-xl border border-line bg-panel p-4">
              <span className="w-32 shrink-0 font-mono text-lattice">{when}</span>
              <span className="text-mute">{what}</span>
            </li>
          ))}
        </ol>
        <a
          href={`https://x.com/${X_HANDLE}`}
          target="_blank"
          rel="noreferrer"
          className="mt-8 inline-block rounded-xl border border-lattice px-5 py-3 text-sm font-semibold text-lattice hover:bg-lattice hover:text-void"
        >
          Follow @{X_HANDLE} for weekly dev logs
        </a>
      </section>

      {SHOR_ADDRESS && (
        <section className="mx-auto max-w-6xl px-5 pb-8">
          <div className="rounded-2xl border border-line bg-panel p-6 text-sm text-mute">
            <p className="font-mono text-xs tracking-[0.3em] text-ink">$SHOR · COMMUNITY TOKEN</p>
            <p className="mt-3 break-all font-mono text-ink">{SHOR_ADDRESS}</p>
            <p className="mt-3">
              $SHOR is a community token for the Merkle Men. It gives no ownership, revenue, governance-over-security, or
              any other rights, and nothing here is a promise of value. Always verify the contract address. Imitations exist.
            </p>
          </div>
        </section>
      )}
    </>
  );
}
