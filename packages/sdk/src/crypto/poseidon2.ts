/**
 * Poseidon2 over BN254's scalar field (t = 4, d = 5, 8 full + 56 partial rounds), matching
 * Barretenberg's permutation and the sponge in noir-lang/poseidon v0.4.0 `Poseidon2::hash`.
 * Constants: ./poseidon2-bn254-t4.json. Cross-checked against vectors/shorproof-v1.json.
 */
import params from "./poseidon2-bn254-t4.json" with { type: "json" };

export const FIELD_MODULUS: bigint = BigInt(params.field);
const P = FIELD_MODULUS;
const DIAG = params.internal_matrix_diagonal_minus_one.map((x) => BigInt(x));
const RC = params.round_constants.map((r) => r.map((x) => BigInt(x)));
const RATE = 3;

const sbox = (x: bigint): bigint => {
  const x2 = (x * x) % P;
  return (((x2 * x2) % P) * x) % P;
};

function external(s: bigint[]): void {
  const [a, b, c, d] = s as [bigint, bigint, bigint, bigint];
  const t0 = a + b;
  const t1 = c + d;
  const t2 = 2n * b + t1;
  const t3 = 2n * d + t0;
  const t4 = 4n * t1 + t3;
  const t5 = 4n * t0 + t2;
  s[0] = (t3 + t5) % P;
  s[1] = t5 % P;
  s[2] = (t2 + t4) % P;
  s[3] = t4 % P;
}

function internal(s: bigint[]): void {
  const sum = (s[0]! + s[1]! + s[2]! + s[3]!) % P;
  for (let i = 0; i < 4; i++) s[i] = (s[i]! * DIAG[i]! + sum) % P;
}

export function permute(input: readonly bigint[]): bigint[] {
  if (input.length !== 4) throw new Error("Poseidon2 state must have 4 elements");
  const s = input.map((x) => toField(x));
  external(s);
  for (let r = 0; r < 4; r++) {
    for (let i = 0; i < 4; i++) s[i] = sbox((s[i]! + RC[r]![i]!) % P);
    external(s);
  }
  for (let r = 4; r < 60; r++) {
    s[0] = sbox((s[0]! + RC[r]![0]!) % P);
    internal(s);
  }
  for (let r = 60; r < 64; r++) {
    for (let i = 0; i < 4; i++) s[i] = sbox((s[i]! + RC[r]![i]!) % P);
    external(s);
  }
  return s;
}

/** noir-lang/poseidon `Poseidon2::hash(inputs, inputs.length)`. */
export function poseidon2Hash(inputs: readonly bigint[]): bigint {
  const n = inputs.length;
  let s: bigint[] = [0n, 0n, 0n, (BigInt(n) << 64n) % P];
  const full = Math.floor(n / RATE);
  for (let k = 0; k < full; k++) {
    for (let i = 0; i < RATE; i++) s[i] = (s[i]! + toField(inputs[k * RATE + i]!)) % P;
    s = permute(s);
  }
  const rem = n % RATE;
  for (let j = 0; j < rem; j++) s[j] = (s[j]! + toField(inputs[n - rem + j]!)) % P;
  if (n === 0 || rem !== 0) s = permute(s);
  return s[0]!;
}

/** Reject anything that isn't already a canonical field element (no silent reduction). */
export function toField(x: bigint): bigint {
  if (x < 0n || x >= P) throw new Error(`not a canonical BN254 field element: ${x}`);
  return x;
}
