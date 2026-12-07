/**
 * Phase 0 spike: X-Wing note encryption — timing, sizes, and calldata cost estimate.
 * Run: pnpm spike:xwing
 */
import { randomBytes } from "@noble/hashes/utils.js";
import { XWING_CIPHERTEXT_BYTES, kemKeyPairFromSeed, openNote, sealNote, sealedSize } from "../src/crypto/kem";

const N = 200;
const OPENING_BYTES = 128; // npk(32) asset(20→32) value(16→32) rho(32) — padded to 128

function bench(label: string, fn: () => void): number {
  for (let i = 0; i < 10; i++) fn(); // warm-up
  const t0 = performance.now();
  for (let i = 0; i < N; i++) fn();
  const ms = (performance.now() - t0) / N;
  console.log(`${label.padEnd(28)} ${ms.toFixed(3)} ms/op`);
  return ms;
}

const kp = kemKeyPairFromSeed(randomBytes(32));
const cm = randomBytes(32);
const opening = randomBytes(OPENING_BYTES);
const sealed = sealNote(kp.publicKey, opening, cm);
const foreign = sealNote(kemKeyPairFromSeed(randomBytes(32)).publicKey, opening, cm);

console.log(`node ${process.version}, N=${N}\n`);
bench("keygen (from seed)", () => kemKeyPairFromSeed(randomBytes(32)));
bench("seal (encapsulate+AEAD)", () => sealNote(kp.publicKey, opening, cm));
const own = bench("open (own note)", () => openNote(kp.secretKey, sealed, cm));
const miss = bench("trial-decrypt miss", () => openNote(kp.secretKey, foreign, cm));

const size = sealedSize(OPENING_BYTES);
const nonzero = sealed.reduce((n, b) => n + (b === 0 ? 0 : 1), 0);
const calldataGas = nonzero * 16 + (size - nonzero) * 4; // EIP-2028
console.log(`
sizes:
  public key (address part)  1216 B
  X-Wing ciphertext          ${XWING_CIPHERTEXT_BYTES} B
  sealed note (128 B opening) ${size} B
calldata (L2 intrinsic, EIP-2028): ~${calldataGas.toLocaleString()} gas per sealed note
  vs UltraHonk verify ~2.4M gas  →  ~${((calldataGas / 2_400_000) * 100).toFixed(1)}% overhead
  (Robinhood Chain perL1CalldataByte = 0 today; re-measure if L1 pricing is enabled)
scanning: ~${Math.round(1000 / miss).toLocaleString()} foreign notes/sec/core trial-decrypted
  → 100k notes ≈ ${((100_000 * miss) / 1000).toFixed(1)} s single-threaded (own-note open ${own.toFixed(3)} ms)`);
