import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * bb.js's default WASM loader imports two 4 MB modules that hold the WASM as `data:` URLs and
 * fetch()es them, which our CSP blocks (no `data:` in connect-src). The worker always passes
 * `wasmPath` (public/bb/, from scripts/sync-bb-wasm.mjs), so swap those modules for a stub that
 * fails loudly: 8 MB less to deploy, and no silent fallback if wasmPath is ever dropped.
 */
function dropEmbeddedBbWasm(): Plugin {
  const STUB = "\0shorproof:bb-embedded-wasm";
  return {
    name: "shorproof:drop-embedded-bb-wasm",
    enforce: "pre",
    resolveId(source, importer) {
      if (
        importer &&
        /[\\/]@aztec[\\/]bb\.js[\\/].*fetch_code[\\/]browser[\\/]/.test(importer) &&
        /^\.\/barretenberg(-threads)?\.js$/.test(source)
      ) {
        return STUB;
      }
    },
    load(id) {
      if (id === STUB) {
        return 'throw new Error("bb.js was not given wasmPath; its embedded data: URL WASM is not shipped (see apps/web/scripts/sync-bb-wasm.mjs)");';
      }
    },
  };
}

/**
 * Cross-origin isolation (COOP + COEP) unlocks SharedArrayBuffer, so the prover can use every
 * core: ~0.3 s instead of ~0.8 s for a joinsplit. The production server must send the same
 * headers (deploy/vps/nginx-app.conf). Everything the app loads is same-origin, so
 * `require-corp` costs nothing.
 */
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

/**
 * The production Content-Security-Policy (mirrored in deploy/vps/nginx-app.conf). `vite preview`
 * serves the build with it so a policy violation shows up before deploying. Only
 * 'wasm-unsafe-eval' is relaxed: the prover compiles WebAssembly. No inline scripts, no eval,
 * no third-party origins except the RPC and relayer the app talks to.
 */
export function contentSecurityPolicy(connect: string[]): string {
  return [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self'",
    `connect-src 'self' ${connect.join(" ")}`,
    "img-src 'self' data:",
    "style-src 'self'",
    "font-src 'self'",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** VITE_INDEXER_URL is one URL or one per pool, "v3=https://…,v2=https://…" (src/lib/config.ts). */
const indexerUrls = (raw: string | undefined): string[] =>
  !raw?.trim() ? [] : /^v\d+=/.test(raw.trim()) ? raw.split(",").map((p) => p.slice(p.indexOf("=") + 1).trim()) : [raw.trim()];

// CSP sources are origins: the indexers usually sit on the relayer's host under /indexer/.
const previewConnect = [
  ...new Set(
    [process.env.VITE_RPC_URL || "https://rpc.testnet.chain.robinhood.com", process.env.VITE_RELAYER_URL, ...indexerUrls(process.env.VITE_INDEXER_URL)]
      .filter((x): x is string => !!x)
      .map((x) => new URL(x).origin),
  ),
];

export default defineConfig({
  plugins: [dropEmbeddedBbWasm(), react(), tailwindcss()],
  server: { headers: isolation, port: 5173, strictPort: true },
  preview: {
    headers: { ...isolation, "Content-Security-Policy": contentSecurityPolicy(previewConnect) },
    port: 4173,
    strictPort: true,
  },
  // Worker bundles get their own plugin list; the prover worker is where bb.js runs.
  worker: { format: "es", plugins: () => [dropEmbeddedBbWasm()] },
  // bb.js and the Noir WASM packages locate their workers and .wasm files relative to
  // import.meta.url, which dependency pre-bundling would break.
  optimizeDeps: { exclude: ["@aztec/bb.js", "@noir-lang/noir_js", "@noir-lang/acvm_js", "@noir-lang/noirc_abi"] },
  build: { target: "es2022", sourcemap: false, chunkSizeWarningLimit: 4096 },
});
