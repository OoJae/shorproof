/**
 * Shorproof guilloche geometry: shared by the WebGL seal, the SVG mark, and the brand images.
 *
 * Every shape is a family of `n` closed (or open) strands, each sampled at t ∈ [0, 1].
 * Pure functions, no randomness without a seed, so server and client render identical art.
 */

export type Pt = [number, number, number];
const TAU = Math.PI * 2;

/** Deterministic hash in [0, 1). */
export function hash01(i: number, salt = 0): number {
  const s = Math.sin(i * 127.1 + salt * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

export type RingOpts = { R?: number; r?: number; winds?: number; scallop?: number };

/**
 * The lattice seal: a torus with strands winding both ways around the tube.
 * Strand k alternates direction, so neighbouring strands cross and the crossings form a lattice.
 * Seen face-on it's a classic guilloche band; tilted, it's a woven ring.
 */
export function latticeRing(k: number, n: number, t: number, o: RingOpts = {}): Pt {
  const R = o.R ?? 0.68;
  const r = o.r ?? 0.3;
  const p = o.winds ?? 9;
  const scallop = o.scallop ?? 0.06;
  const dir = k % 2 === 0 ? 1 : -1;
  const j = Math.floor(k / 2);
  const pairs = Math.ceil(n / 2);
  const phase = (TAU * j) / pairs;
  const th = TAU * t;
  const a = dir * p * th + phase;
  const rr = r * (1 + scallop * Math.cos(3 * p * th));
  const rad = R + rr * Math.cos(a);
  return [rad * Math.cos(th), rad * Math.sin(th), rr * Math.sin(a)];
}

export type RosetteOpts = { petals?: number; depth?: number; twist?: number; inner?: number; relief?: number };

/**
 * A rose-engine rosette: nested scalloped rings, each slightly rotated, like the medallion on a
 * banknote or a stock certificate. On the site it stands for today's (elliptic-curve) seal.
 */
export function rosette(k: number, n: number, t: number, o: RosetteOpts = {}): Pt {
  const petals = o.petals ?? 12;
  const depth = o.depth ?? 0.22;
  const twist = o.twist ?? 0.32;
  const inner = o.inner ?? 0.22;
  const relief = o.relief ?? 0.05;
  const u = n <= 1 ? 1 : k / (n - 1);
  const s = inner + (1 - inner) * Math.pow(u, 0.85);
  const th = TAU * t;
  const wave = Math.cos(petals * th + k * twist);
  const rho = s * (1 - depth + depth * wave) * 0.95;
  return [rho * Math.cos(th), rho * Math.sin(th), relief * s * wave];
}

/**
 * The broken seal: shards of nested elliptic curves y² = x³ + b (secp256k1 is b = 7),
 * scattered around where the ring was. Open strands: t = 0 is the top arm, t = 1 the bottom arm.
 */
export const SHARDS = 9;
export function brokenCurves(k: number, n: number, t: number): Pt {
  const c = k % SHARDS;
  const per = Math.ceil(n / SHARDS);
  const j = Math.floor(k / SHARDS);
  const v = per <= 1 ? 0 : j / (per - 1);
  const b = 2.5 + 9 * v; // nested curves inside one shard
  const Y = 2.6;
  const y = Y * (1 - 2 * t);
  const x = Math.cbrt(y * y - b);
  // Place each shard on a loose ring, each turned a different way, spread in depth.
  const ang = (TAU * c) / SHARDS + (hash01(c, 5) - 0.5) * 0.55;
  const rad = 0.5 + 0.42 * hash01(c, 6);
  const ox = Math.cos(ang) * rad;
  const oy = Math.sin(ang) * rad * 0.85;
  const oz = (hash01(c, 7) - 0.5) * 1.5;
  const rot = ang + (hash01(c, 4) - 0.5) * 1.6;
  const sc = 0.085 + 0.05 * hash01(c, 8);
  const sx = x * sc;
  const sy = y * sc;
  const cs = Math.cos(rot);
  const sn = Math.sin(rot);
  return [sx * cs - sy * sn + ox, sx * sn + sy * cs + oy, oz];
}

/* ---------- SVG helpers ---------- */

export type Projection = { tiltX?: number; spin?: number; yaw?: number; dist?: number; focal?: number };

function project([x0, y0, z0]: Pt, pr: Projection): [number, number, number] {
  const spin = pr.spin ?? 0;
  const tilt = pr.tiltX ?? 0;
  const yaw = pr.yaw ?? 0;
  // Spin about the shape's own axis (z), tilt about x, yaw about y.
  let x = x0 * Math.cos(spin) - y0 * Math.sin(spin);
  let y = x0 * Math.sin(spin) + y0 * Math.cos(spin);
  let z = z0;
  const y1 = y * Math.cos(tilt) - z * Math.sin(tilt);
  const z1 = y * Math.sin(tilt) + z * Math.cos(tilt);
  y = y1;
  z = z1;
  const x2 = x * Math.cos(yaw) + z * Math.sin(yaw);
  const z2 = -x * Math.sin(yaw) + z * Math.cos(yaw);
  x = x2;
  z = z2;
  if (!pr.dist) return [x, y, z];
  const f = (pr.focal ?? pr.dist) / (pr.dist - z);
  return [x * f, y * f, z];
}

const round = (v: number, p: number) => {
  const f = 10 ** p;
  return Math.round(v * f) / f;
};

/**
 * Builds one SVG path `d` per strand, mapped into a square viewBox of `size`.
 * y is flipped so +y points up, matching the WebGL scene. Uses implicit line-to after the
 * first point and `precision` decimals to keep the markup small.
 */
export function strandPaths(
  shape: (k: number, n: number, t: number) => Pt,
  n: number,
  samples: number,
  size: number,
  pr: Projection = {},
  closed = true,
  precision = 1,
): string[] {
  const half = size / 2;
  const out: string[] = [];
  for (let k = 0; k < n; k++) {
    const pts: string[] = [];
    for (let i = 0; i <= samples; i++) {
      if (closed && i === samples) break;
      const [x, y] = project(shape(k, n, i / samples), pr);
      pts.push(`${round(half + x * half, precision)} ${round(half - y * half, precision)}`);
    }
    out.push(`M${pts.join(" ")}${closed ? "Z" : ""}`);
  }
  return out;
}
