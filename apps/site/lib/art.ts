import { latticeRing, rosette, strandPaths, type Projection } from "@/lib/guilloche";

/**
 * Named guilloche artworks, prerendered as static SVG files at /art/<name>.svg.
 * Served as images so the paths are cached once instead of inlined (and duplicated) in every page.
 */
const COPPER = "#D9773F";
const BONE = "#EDE8DF";
const ASH = "#9A948A";

type Spec = {
  kind?: "rosette" | "ring";
  petals?: number;
  twist?: number;
  depth?: number;
  winds?: number;
  strands: number;
  samples: number;
  stroke: string;
  width: number;
  projection?: Projection;
};

const product = (petals: number, twist: number, depth: number): Spec => ({ petals, twist, depth, strands: 14, samples: 200, stroke: COPPER, width: 0.32 });
const family = (petals: number, twist: number, depth: number): Spec => ({ petals, twist, depth, strands: 22, samples: 300, stroke: COPPER, width: 0.22 });
const hero = (petals: number, twist: number, depth: number): Spec => ({ petals, twist, depth, strands: 30, samples: 380, stroke: COPPER, width: 0.16 });
const cert = (stroke: string): Spec => ({ petals: 14, twist: 0.28, depth: 0.22, strands: 34, samples: 400, stroke, width: 0.14 });

export const ART = {
  "p-qscore": product(8, 0.2, 0.28),
  "p-pool": product(12, 0.32, 0.22),
  "p-swaps": product(16, 0.45, 0.18),
  "p-agents": product(6, 0.6, 0.34),
  "p-bounty": product(20, 0.25, 0.14),
  "p-mainnet": product(10, 0.9, 0.25),
  "f-qscore": family(8, 0.2, 0.28),
  "f-pool": family(12, 0.32, 0.22),
  "f-swaps": family(16, 0.45, 0.18),
  "f-agents": family(6, 0.6, 0.34),
  "f-bounty": family(20, 0.25, 0.14),
  "f-mainnet": family(10, 0.9, 0.25),
  "hero-claims": hero(9, 0.5, 0.26),
  "hero-testnet": hero(16, 0.45, 0.18),
  "hero-brand": hero(14, 0.28, 0.2),
  "hero-treasury": hero(12, 0.36, 0.22),
  "hero-exposure": hero(18, 0.4, 0.2),
  "cert-danger": cert(COPPER),
  "cert-warn": cert(BONE),
  "cert-neutral": cert(ASH),
  "lost-score": { petals: 7, twist: 0.7, depth: 0.22, strands: 26, samples: 320, stroke: ASH, width: 0.2 },
  "lost-page": { petals: 5, twist: 1.1, depth: 0.4, strands: 26, samples: 320, stroke: COPPER, width: 0.2 },
  "ring-fallback": { kind: "ring", strands: 40, samples: 420, stroke: COPPER, width: 0.18, projection: { tiltX: -1.12, spin: 0.4 } },
} satisfies Record<string, Spec>;

export type ArtName = keyof typeof ART;

export function artSvg(name: ArtName): string {
  const s: Spec = ART[name];
  const paths =
    s.kind === "ring"
      ? strandPaths((k, n, t) => latticeRing(k, n, t, { winds: s.winds }), s.strands, s.samples, 100, s.projection)
      : strandPaths((k, n, t) => rosette(k, n, t, { petals: s.petals, twist: s.twist, depth: s.depth }), s.strands, s.samples, 100, s.projection);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
    `<g fill="none" stroke="${s.stroke}" stroke-width="${s.width}" stroke-linejoin="round">` +
    paths.map((d) => `<path d="${d}"/>`).join("") +
    `</g></svg>`
  );
}
