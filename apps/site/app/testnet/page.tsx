import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Live on testnet",
  description: "Shorproof's shielded pool on Robinhood Chain testnet: contracts and every transaction, with real ZK proofs.",
};

const EXPLORER = "https://explorer.testnet.chain.robinhood.com";

const contracts: [string, string][] = [
  ["Pool v0", "0x88142Abade2578a45Ff5dBC20FdD46F530a0af8c"],
  ["Joinsplit verifier (ZK UltraHonk)", "0xEA9Ad73708257ebD00Bf2A106C76B78a093E1628"],
];

const txs: { step: string; hash: string; gas: string; note: string }[] = [
  {
    step: "Shield 1 TSLA (test)",
    hash: "0x7f3e39f78b7602dd5cf853c22b369e40b96fa4f900b088406d823a449b7b006f",
    gas: "992,252",
    note: "Only a hash is public. The note opening is sealed with X-Wing (ML-KEM-768 + X25519).",
  },
  {
    step: "Private spend: unshield 0.4, keep 0.6 private",
    hash: "0xce79411bc79f94f95820263e8ccd056934c713cd46e1f374978a2623a42fd772",
    gas: "4,620,604",
    note: "ZK proof generated on a laptop in under 1 second.",
  },
  {
    step: "Spend the private change note",
    hash: "0x268a6df8d544ebaf335335b4a01c3a6b4e2b37548505d57323e60f80e408fd0b",
    gas: "4,683,297",
    note: "A note that only ever existed inside the pool, found by post-quantum trial decryption.",
  },
];

const notYet = [
  "The relayer runs on testnet but isn't a public endpoint yet. With few users, timing and amounts can still link deposits to withdrawals; this improves as the pool grows.",
  "No emergency layer yet (canaries, exit hatch, rate limits). Deposits are capped per asset.",
  "The stock-token issuer can pause, blocklist or burn tokens, including tokens held by the pool.",
  "Unaudited. Testnet only. Proof soundness relies on BN254 in v1 (see Honest claims).",
];

export default function Testnet() {
  return (
    <div className="mx-auto max-w-5xl px-5 py-16">
      <p className="font-mono text-xs tracking-[0.3em] text-lattice">BUILDING IN PUBLIC</p>
      <h1 className="mt-3 text-4xl font-bold">Live on Robinhood Chain testnet</h1>
      <p className="mt-4 max-w-3xl text-mute">
        Real test stock tokens, shielded and spent with real zero-knowledge proofs. Every transaction is below, so check
        them yourself.
      </p>

      <h2 className="mt-12 text-xl font-semibold">Contracts</h2>
      <ul className="mt-4 space-y-2 font-mono text-sm">
        {contracts.map(([name, addr]) => (
          <li key={addr}>
            <span className="text-mute">{name}: </span>
            <a className="break-all text-lattice hover:underline" href={`${EXPLORER}/address/${addr}`} target="_blank" rel="noreferrer">
              {addr}
            </a>
          </li>
        ))}
      </ul>

      <h2 className="mt-12 text-xl font-semibold">End-to-end run</h2>
      <div className="mt-4 overflow-x-auto rounded-2xl border border-line">
        <table className="w-full min-w-[720px] text-sm">
          <thead className="bg-panel text-left text-xs text-mute">
            <tr>
              <th className="p-4 font-normal">Step</th>
              <th className="p-4 font-normal">Transaction</th>
              <th className="p-4 font-normal">Gas</th>
            </tr>
          </thead>
          <tbody>
            {txs.map((t) => (
              <tr key={t.hash} className="border-t border-line/60 align-top">
                <td className="p-4">
                  <p className="font-semibold">{t.step}</p>
                  <p className="mt-1 text-mute">{t.note}</p>
                </td>
                <td className="p-4 font-mono">
                  <a className="text-lattice hover:underline" href={`${EXPLORER}/tx/${t.hash}`} target="_blank" rel="noreferrer">
                    {t.hash.slice(0, 10)}…{t.hash.slice(-6)}
                  </a>
                </td>
                <td className="p-4 font-mono text-mute">{t.gas}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-3 text-xs text-mute">
        About $0.13 per private transfer at today&apos;s Robinhood Chain gas price. Proof verification is ~3.5M gas of that.
      </p>

      <div className="mt-12 rounded-2xl border border-line bg-panel p-6 text-sm leading-relaxed text-mute">
        <p className="font-semibold text-ink">What this version does not do yet</p>
        <ul className="mt-3 list-disc space-y-2 pl-5">
          {notYet.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}
