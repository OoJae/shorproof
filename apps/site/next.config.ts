import path from "node:path";
import type { NextConfig } from "next";

const config: NextConfig = {
  // Self-contained server build (node apps/site/server.js), so the site runs on any Node host or in Docker.
  output: "standalone",
  outputFileTracingRoot: path.join(import.meta.dirname, "../.."),
  // Fonts read with fs at request time by the OG/brand image routes.
  outputFileTracingIncludes: { "/**": ["./assets/fonts/*"] },
  // Workspace packages ship TypeScript source.
  transpilePackages: ["@shorproof/chain", "@shorproof/qscore"],
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default config;
