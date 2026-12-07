// Static server for the spike with the headers multithreaded WASM needs (SharedArrayBuffer).
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const files = {
  "/": [join(here, "index.html"), "text/html"],
  "/circuit.json": [join(here, "../../target/joinsplit.json"), "application/json"],
  "/witness.gz": [join(here, "../../target/joinsplit.gz"), "application/octet-stream"],
};
const port = Number(process.env.PORT ?? 8790);
createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  const hit = files[path] ?? (/^\/[\w.-]+\.js$/.test(path) ? [join(here, "dist", path), "text/javascript"] : null);
  try {
    if (!hit) throw new Error("404");
    const body = readFileSync(hit[0]);
    res.writeHead(200, {
      "content-type": hit[1],
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-embedder-policy": "require-corp",
      "cache-control": "no-store",
    });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
}).listen(port, () => console.log(`spike on http://localhost:${port}`));
