/** CLI: pnpm --filter @shorproof/qscore score 0xADDRESS */
import { scoreAddress } from "../src/index";

const addr = process.argv[2];
if (!addr) {
  console.error("usage: score <address>");
  process.exit(1);
}
const t0 = performance.now();
const r = await scoreAddress(addr);
console.log(JSON.stringify(r, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
console.error(`scored in ${Math.round(performance.now() - t0)} ms`);
