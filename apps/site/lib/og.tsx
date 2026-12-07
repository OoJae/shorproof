import "server-only";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { brokenCurves, latticeRing, rosette, strandPaths, type Projection } from "@/lib/guilloche";
import { WORDMARK_D, WORDMARK_SMALL_D, WORDMARK_SMALL_VIEWBOX, WORDMARK_VIEWBOX } from "@/lib/wordmark";

export const C = {
  onyx: "#0B0A09",
  graphite: "#161412",
  rule: "#2B2824",
  bone: "#EDE8DF",
  ash: "#9A948A",
  copper: "#D9773F",
} as const;

const font = (f: string) => readFile(join(process.cwd(), "assets/fonts", f));

/** Fonts for next/og ImageResponse (static instances; satori can't read variable fonts). */
export async function ogFonts() {
  const [display, italic, sans, mono] = await Promise.all([
    font("BodoniModa-Display-500.ttf"),
    font("BodoniModa-Display-Italic-500.ttf"),
    font("InstrumentSans-500.ttf"),
    font("FragmentMono-Regular.ttf"),
  ]);
  return [
    { name: "Bodoni", data: display, style: "normal" as const, weight: 500 as const },
    { name: "Bodoni", data: italic, style: "italic" as const, weight: 500 as const },
    { name: "Instrument", data: sans, style: "normal" as const, weight: 500 as const },
    { name: "Fragment", data: mono, style: "normal" as const, weight: 400 as const },
  ];
}

const uri = (svg: string) => `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;

/** The lattice seal as a data-URI SVG, for <img> inside ImageResponse. */
type SealOpts = {
  strands?: number;
  samples?: number;
  projection?: Projection;
  stroke?: string;
  width?: number;
  opacity?: number;
  kind?: "ring" | "rosette" | "curves";
};

export function sealImage({
  strands = 44,
  samples = 520,
  projection = { tiltX: -1.12, spin: 0.4, dist: 3.4 },
  stroke = C.copper,
  width = 0.16,
  opacity = 0.75,
  kind = "ring",
}: SealOpts = {}) {
  const paths =
    kind === "ring"
      ? strandPaths((k, n, t) => latticeRing(k, n, t), strands, samples, 100, projection)
      : kind === "rosette"
        ? strandPaths((k, n, t) => rosette(k, n, t), strands, samples, 100, projection)
        : strandPaths(brokenCurves, strands, samples, 100, projection, false); // open strands
  return uri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g fill="none" stroke="${stroke}" stroke-width="${width}" stroke-opacity="${opacity}">${paths
      .map((d) => `<path d="${d}"/>`)
      .join("")}</g></svg>`,
  );
}

/** The flat mark (face-on ring) as a data-URI SVG. */
export function markImage({ color = C.copper as string, small = false } = {}) {
  const paths = strandPaths(
    (k, n, t) => latticeRing(k, n, t, { R: 0.62, r: small ? 0.27 : 0.3, winds: small ? 5 : 7, scallop: 0 }),
    small ? 4 : 6,
    small ? 120 : 180,
    100,
  );
  return uri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g fill="none" stroke="${color}" stroke-width="${small ? 5 : 2.6}" stroke-linejoin="round">${paths
      .map((d) => `<path d="${d}"/>`)
      .join("")}</g></svg>`,
  );
}

export function wordmarkImage({ color = C.bone as string, small = false } = {}) {
  return uri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${small ? WORDMARK_SMALL_VIEWBOX : WORDMARK_VIEWBOX}"><path fill="${color}" d="${small ? WORDMARK_SMALL_D : WORDMARK_D}"/></svg>`,
  );
}
