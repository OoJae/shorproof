// Writes the static SVG brand files from the same geometry the site renders.
// Run from apps/site:  node scripts/brand-svgs.mjs
import { writeFileSync } from "node:fs";
import { latticeRing, strandPaths } from "../lib/guilloche.ts";
import { WORDMARK_D, WORDMARK_VIEWBOX, WORDMARK_ASPECT } from "../lib/wordmark.ts";

const COPPER = "#D9773F";
const ONYX = "#0B0A09";
const BONE = "#EDE8DF";

const mark = (small) =>
  strandPaths(
    (k, n, t) => latticeRing(k, n, t, { R: 0.62, r: small ? 0.27 : 0.3, winds: small ? 5 : 7, scallop: 0 }),
    small ? 4 : 6,
    small ? 120 : 180,
    100,
  );
const g = (paths, color, width) =>
  `<g fill="none" stroke="${color}" stroke-width="${width}" stroke-linejoin="round">${paths.map((d) => `<path d="${d}"/>`).join("")}</g>`;

const full = mark(false);
const small = mark(true);

writeFileSync("public/brand/mark.svg", `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" role="img" aria-label="Shorproof">${g(full, COPPER, 2.6)}</svg>\n`);
writeFileSync("public/brand/mark-small.svg", `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" role="img" aria-label="Shorproof">${g(small, COPPER, 5)}</svg>\n`);
// Favicon: the small cut on an onyx tile so it reads on light browser chrome too.
writeFileSync(
  "app/icon.svg",
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="22" fill="${ONYX}"/><g transform="translate(8 8) scale(0.84)">${g(small, COPPER, 6)}</g></svg>\n`,
);
// Lockup: mark + wordmark. Mark height = 2.4× cap height; gap = 0.9× cap height.
const [vx, vy, vw, vh] = WORDMARK_VIEWBOX.split(" ").map(Number);
const capH = vh;
const markH = capH * 2.4;
const gap = capH * 0.9;
const W = markH + gap + vw;
const H = markH;
writeFileSync(
  "public/brand/lockup.svg",
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Shorproof">` +
    `<g transform="scale(${markH / 100})">${g(full, COPPER, 2.6)}</g>` +
    `<path fill="${BONE}" transform="translate(${markH + gap - vx} ${(H - capH) / 2 - vy})" d="${WORDMARK_D}"/></svg>\n`,
);
console.log("wrote mark.svg, mark-small.svg, lockup.svg, app/icon.svg", { aspect: WORDMARK_ASPECT });
