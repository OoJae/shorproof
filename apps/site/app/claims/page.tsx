import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Honest claims",
  description: "Exactly what Shorproof v1 does and does not protect against a quantum adversary.",
};

const rows: [string, string, string, "yes" | "no" | "partial"][] = [
  [
    "Past trades stay confidential after Q-Day (no harvest-now-decrypt-later)",
    "Yes (pending review). Hash commitments, hash-based self-note encryption, and X-Wing (ML-KEM-768 + X25519) for notes sent to others. Proofs use the ZK variant of UltraHonk, which hides through random masking.",
    "Yes",
    "partial",
  ],
  [
    "Funds safe against a live quantum attacker",
    "No. v1 proof soundness relies on BN254, which a quantum computer breaks. Mitigations: TVL caps, withdrawal rate limits, quantum canaries, a hash-based exit hatch, and a published BN254 sunset date.",
    "Yes, with hash-based STARK proofs verified on-chain (Stylus if activations reopen, otherwise Solidity)",
    "no",
  ],
  ["Spend authorization", "Hash-based (knowledge of a preimage). No ECDSA inside the pool.", "Hash-based", "yes"],
  ["Admin / timelock keys", "secp256k1, so vulnerable. They're behind long timelocks and can only restrict, never seize.", "Hash-based signatures (WOTS+/XMSS)", "no"],
  [
    "Things outside our control",
    "The chain's own keys, stock-token issuer admin keys (which can freeze or pause tokens), and your EOA when you deposit or withdraw.",
    "Same. We disclose them.",
    "no",
  ],
];

const dot = { yes: "bg-lattice", partial: "bg-signal", no: "bg-danger" } as const;

export default function Claims() {
  return (
    <div className="mx-auto max-w-5xl px-5 py-16">
      <p className="font-mono text-xs tracking-[0.3em] text-lattice">HONEST CLAIMS MATRIX</p>
      <h1 className="mt-3 text-4xl font-bold">What “Shorproof” means, exactly</h1>
      <p className="mt-4 max-w-3xl text-mute">
        Quantum marketing is full of overclaims, and cryptographers on X will catch every one of them. Here&apos;s
        precisely what v1 protects, what it doesn&apos;t, and what changes later.
      </p>

      <div className="mt-10 overflow-x-auto rounded-2xl border border-line">
        <table className="w-full min-w-[720px] text-sm">
          <thead className="bg-panel text-left text-xs text-mute">
            <tr>
              <th className="p-4 font-normal">Property</th>
              <th className="p-4 font-normal">v1 (now)</th>
              <th className="p-4 font-normal">After Phase 3</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([prop, v1, later, s]) => (
              <tr key={prop} className="border-t border-line/60 align-top">
                <td className="p-4 font-semibold">
                  <span className={`mr-2 inline-block h-2 w-2 rounded-full ${dot[s]}`} />
                  {prop}
                </td>
                <td className="p-4 text-mute">{v1}</td>
                <td className="p-4 text-mute">{later}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-10 rounded-2xl border border-line bg-panel p-6 text-sm leading-relaxed text-mute">
        <p className="font-semibold text-ink">On the zero-knowledge claim</p>
        <p className="mt-2">
          “v1 uses the zero-knowledge variant of UltraHonk, whose hiding comes from random masking rather than a hardness
          assumption. Under the scheme&apos;s analysis (under independent review), recorded proofs reveal nothing about
          private inputs, even to a quantum adversary. Soundness depends on BN254 and fails once a cryptographically
          relevant quantum computer exists.”
        </p>
        <p className="mt-3">
          If you&apos;re a cryptographer and you disagree, we want to hear it. Tell us publicly. We&apos;ll update this page
          and credit you.
        </p>
      </div>
    </div>
  );
}
