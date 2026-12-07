import type { Metadata } from "next";
import { PageHero } from "@/components/ui/PageHero";
import { Mark } from "@/components/brand/Mark";
import { Wordmark } from "@/components/brand/Wordmark";
import { Art } from "@/components/brand/Art";
import type { ArtName } from "@/lib/art";
import { Stamp } from "@/components/brand/Stamp";
import { BRAND_IMAGES } from "@/lib/brand-images";

export const metadata: Metadata = {
  title: "Brand kit",
  description: "The Shorproof mark, wordmark, colours, type, guilloche patterns and launch images.",
};

const colours = [
  { name: "Onyx", hex: "#0B0A09", use: "Background. Warm black, like a lacquered watch dial.", ratio: "—", dark: true },
  { name: "Graphite", hex: "#161412", use: "Raised surfaces, the ticker band.", ratio: "—", dark: true },
  { name: "Rule", hex: "#2B2824", use: "Hairline rules. Decorative only.", ratio: "1.35", dark: true },
  { name: "Bone", hex: "#EDE8DF", use: "Primary text and the rosette.", ratio: "16.2", dark: false },
  { name: "Ash", hex: "#9A948A", use: "Secondary text and metadata.", ratio: "6.6", dark: false },
  { name: "Copper", hex: "#D9773F", use: "The one accent: the seal, primary actions, exposed verdicts.", ratio: "6.3", dark: false },
];

const family: { name: string; art: ArtName; petals: number; twist: number }[] = [
  { name: "Q-Score", art: "f-qscore", petals: 8, twist: 0.2 },
  { name: "Shielded pool", art: "f-pool", petals: 12, twist: 0.32 },
  { name: "Private swaps", art: "f-swaps", petals: 16, twist: 0.45 },
  { name: "Agent keys", art: "f-agents", petals: 6, twist: 0.6 },
  { name: "Shor Bounty", art: "f-bounty", petals: 20, twist: 0.25 },
  { name: "Mainnet", art: "f-mainnet", petals: 10, twist: 0.9 },
];

const motion = [
  ["Ease out", "cubic-bezier(0.16, 1, 0.3, 1)", "Entrances, reveals, hovers"],
  ["Ease in-out", "cubic-bezier(0.65, 0, 0.35, 1)", "Morphs, menus"],
  ["Micro", "0.2–0.4s", "Hover, press"],
  ["Reveal", "0.6–1.0s", "Line-masked text, once per element"],
  ["Hero", "0.9–1.4s", "The one choreographed moment"],
  ["Stagger", "0.06–0.1s", "Per line"],
];

const rules: [string, string][] = [
  ["Use copper once per view", "It's the colour of the quantum machine. Spend it on the seal or the primary action, not both at full size."],
  ["Keep the mark in copper or bone", "Never recolour it, add gradients, or put it in a shape other than the onyx tile."],
  ["Set the wordmark, don't type it", "Use the outlined SVGs. The small cut is for anything under about 24 px tall."],
  ["No green, no feathers, no Robinhood names", "We're built on Robinhood Chain and not affiliated with Robinhood Markets, Inc. Say so when it matters."],
  ["Never say quantum-proof", "Past trades stay private after Q-Day; fund safety migrates before it. Link the claims matrix."],
];

function Section({ n, title, children, intro }: { n: string; title: React.ReactNode; intro?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="border-b border-rule py-20 sm:py-28" data-reveal>
      <div className="grid grid-cols-12 gap-x-5 gap-y-4">
        <p className="kicker fade col-span-12 pt-2 md:col-span-3">
          <span className="text-copper">{n}</span>
        </p>
        <div className="col-span-12 md:col-span-9">
          <h2 className="h3 fade">{title}</h2>
          {intro && (
            <p className="fade mt-4 max-w-[60ch] leading-relaxed text-ash" style={{ "--i": 1 } as React.CSSProperties}>
              {intro}
            </p>
          )}
        </div>
      </div>
      <div className="fade mt-12" style={{ "--i": 2 } as React.CSSProperties}>
        {children}
      </div>
    </section>
  );
}

function Download({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} download className="mono link text-xs text-ash hover:text-copper">
      {children} ↓
    </a>
  );
}

export default function Brand() {
  return (
    <>
      <PageHero kicker="Brand kit · v2" lines={["A seal,", <em key="s">not a shield.</em>]} art="hero-brand">
        <p>
          Paper stock certificates were protected by guilloche, machine-cut hairlines that couldn&apos;t be forged. Shorproof&apos;s
          mark is that idea in three dimensions: a ring of strands woven both ways, so every crossing forms a lattice. Its
          copper is the colour of the quantum computer itself.
        </p>
      </PageHero>

      <div className="wrap">
        <Section n="01" title="The mark" intro="The lattice seal, face-on. The full cut has six strands; the small cut has four, for favicons and anything under 32 px.">
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-3">
            <figure className="flex aspect-square items-center justify-center rounded-[1.5rem] border border-rule bg-onyx">
              <Mark className="h-1/2 w-1/2" title="Shorproof mark" />
            </figure>
            <figure className="flex aspect-square items-center justify-center rounded-[1.5rem] bg-bone">
              <Mark className="h-1/2 w-1/2" color="#0B0A09" title="Shorproof mark on bone" />
            </figure>
            <figure className="flex aspect-square items-center justify-center gap-8 rounded-[1.5rem] border border-rule bg-graphite">
              <Mark variant="small" className="h-16 w-16" title="Small cut" />
              <Mark variant="small" className="h-8 w-8" title="Small cut at 32 px" />
              <Mark variant="small" className="h-4 w-4" title="Small cut at 16 px" />
            </figure>
          </div>
          <div className="mt-5 flex flex-wrap gap-6">
            <Download href="/brand/mark.svg">mark.svg</Download>
            <Download href="/brand/mark-small.svg">mark-small.svg</Download>
            <Download href="/brand/assets/mark.png">mark.png (1024)</Download>
          </div>
        </Section>

        <Section n="02" title="Wordmark and lockup" intro="Bodoni Moda caps, outlined. A Didone, like a fashion masthead or an engraved certificate. The small cut uses a text optical size so its hairlines survive in the header.">
          <div className="space-y-5">
            <div className="rounded-[1.5rem] border border-rule px-6 py-14 sm:px-14">
              <Wordmark className="h-auto w-full text-bone" />
            </div>
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
              <div className="flex items-center gap-4 rounded-[1.5rem] border border-rule px-8 py-12">
                <Mark className="h-10 w-10" />
                <Wordmark small className="h-5 w-auto text-bone" title="Shorproof lockup" />
              </div>
              <div className="flex items-center gap-4 rounded-[1.5rem] bg-bone px-8 py-12">
                <Mark className="h-10 w-10" color="#0B0A09" />
                <Wordmark small className="h-5 w-auto" color="#0B0A09" title="Shorproof lockup on bone" />
              </div>
            </div>
          </div>
          <div className="mt-5 flex flex-wrap gap-6">
            <Download href="/brand/wordmark.svg">wordmark.svg</Download>
            <Download href="/brand/wordmark-small.svg">wordmark-small.svg</Download>
            <Download href="/brand/lockup.svg">lockup.svg</Download>
          </div>
        </Section>

        <Section n="03" title="Colour" intro="Near-monochrome, with one accent. Contrast ratios are against Onyx; every text pairing passes WCAG AA.">
          <ul className="grid grid-cols-2 gap-5 md:grid-cols-3">
            {colours.map((c) => (
              <li key={c.name} className="overflow-hidden rounded-[1.5rem] border border-rule">
                <div className="aspect-[4/3]" style={{ background: c.hex }} />
                <div className="p-5">
                  <p className="serif text-2xl">{c.name}</p>
                  <p className="mono mt-1 text-xs text-ash">
                    {c.hex} · {c.ratio === "—" ? "surface" : `${c.ratio}:1`}
                  </p>
                  <p className="mt-3 text-sm leading-relaxed text-ash">{c.use}</p>
                </div>
              </li>
            ))}
          </ul>
        </Section>

        <Section n="04" title="Type" intro="Three faces, three jobs. Sentence case everywhere; mono labels are the only uppercase.">
          <div className="divide-y divide-rule border-y border-rule">
            <div className="grid grid-cols-12 gap-x-5 gap-y-4 py-10">
              <p className="kicker col-span-12 md:col-span-3">Display · Bodoni Moda</p>
              <p className="display col-span-12 !text-[clamp(2.75rem,1.5rem+5vw,6.5rem)] md:col-span-9">
                Private trades that outlive <em className="text-copper">Q-Day.</em>
              </p>
            </div>
            <div className="grid grid-cols-12 gap-x-5 gap-y-4 py-10">
              <p className="kicker col-span-12 md:col-span-3">Text · Instrument Sans</p>
              <p className="lead col-span-12 max-w-[52ch] md:col-span-9">
                Every transaction you sign reveals your public key. Shorproof keeps balances in shielded notes, spent with
                hash-based keys and sealed with post-quantum encryption.
              </p>
            </div>
            <div className="grid grid-cols-12 gap-x-5 gap-y-4 py-10">
              <p className="kicker col-span-12 md:col-span-3">Data · Fragment Mono</p>
              <p className="mono col-span-12 break-all text-sm leading-relaxed text-bone md:col-span-9">
                0xce79411bc79f94f95820263e8ccd056934c713cd46e1f374978a2623a42fd772 · 4,620,604 gas · 835 ms
              </p>
            </div>
          </div>
        </Section>

        <Section n="05" title="The guilloche family" intro="Each product has its own rosette, the way each banknote denomination has its own engraving. Generated from code, so they never drift.">
          <ul className="grid grid-cols-2 gap-5 md:grid-cols-3">
            {family.map((f) => (
              <li key={f.name} className="group rounded-[1.5rem] border border-rule p-6">
                <Art
                  name={f.art}
                  className="mx-auto aspect-square w-4/5 transition-transform duration-[1400ms] ease-[cubic-bezier(0.16,1,0.3,1)] group-hover:rotate-45"
                />
                <p className="mt-5 text-bone">{f.name}</p>
                <p className="mono mt-1 text-xs text-ash">
                  {f.petals} petals · twist {f.twist}
                </p>
              </li>
            ))}
          </ul>
        </Section>

        <Section n="06" title="Stamps" intro="Verdicts are stamped, not badged. The stamp lands with one motion and rests at −9°.">
          <div className="flex flex-wrap items-center gap-10">
            <Stamp id="b1" text="Key exposed" className="h-40 w-40 -rotate-[9deg]" />
            <Stamp id="b2" text="Key not observed" color="#EDE8DF" className="h-40 w-40 -rotate-[9deg]" />
            <Stamp id="b3" text="Live on testnet" color="#9A948A" className="h-40 w-40 -rotate-[9deg]" />
          </div>
        </Section>

        <Section n="07" title="Social and launch images" intro="Rendered by the site from the same geometry and fonts. The token image is the one to upload on the Pons launch form.">
          <ul className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            {Object.entries(BRAND_IMAGES).map(([file, m]) => (
              <li key={file} className="overflow-hidden rounded-[1.5rem] border border-rule">
                <div className="flex items-center justify-center bg-graphite p-4">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={`/brand/assets/${file}`}
                    alt={`${m.label} preview`}
                    width={m.width}
                    height={m.height}
                    loading="lazy"
                    decoding="async"
                    className="h-auto max-h-64 w-auto max-w-full rounded-lg"
                  />
                </div>
                <div className="flex items-baseline justify-between gap-4 p-5">
                  <div>
                    <p className="text-bone">{m.label}</p>
                    <p className="mt-1 text-sm text-ash">{m.use}</p>
                  </div>
                  <Download href={`/brand/assets/${file}`}>{file}</Download>
                </div>
              </li>
            ))}
          </ul>
        </Section>

        <Section n="08" title="Motion" intro="Only transform and opacity move in the page. The 3D seal morphs on the GPU from one scroll value. With reduced motion, nothing animates and the seal snaps between states.">
          <dl className="divide-y divide-rule border-y border-rule">
            {motion.map(([k, v, u]) => (
              <div key={k} className="grid grid-cols-12 gap-x-5 gap-y-1 py-4">
                <dt className="col-span-12 text-bone sm:col-span-3">{k}</dt>
                <dd className="mono col-span-12 text-sm text-bone/85 sm:col-span-5">{v}</dd>
                <dd className="col-span-12 text-sm text-ash sm:col-span-4">{u}</dd>
              </div>
            ))}
          </dl>
        </Section>

        <Section n="09" title="Rules" intro="Legal and credibility first. These aren't style preferences.">
          <ol className="divide-y divide-rule border-y border-rule">
            {rules.map(([t, d], i) => (
              <li key={t} className="grid grid-cols-12 gap-x-5 gap-y-1 py-6">
                <span className="mono col-span-2 text-xs text-copper sm:col-span-1">{String(i + 1).padStart(2, "0")}</span>
                <p className="col-span-10 text-bone sm:col-span-4">{t}</p>
                <p className="col-span-10 col-start-3 text-sm leading-relaxed text-ash sm:col-span-7 sm:col-start-auto">{d}</p>
              </li>
            ))}
          </ol>
        </Section>
      </div>
    </>
  );
}
