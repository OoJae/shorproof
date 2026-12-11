# Shorproof testnet indexer. Build from the repo root:
#   docker build -f services/indexer/Dockerfile -t shorproof-indexer .
#   docker run --env-file indexer.env -p 127.0.0.1:3312:8788 -v shorproof-indexer:/data shorproof-indexer
# It holds no secret: it reads public chain data and serves it to everyone. Settings come from the
# env file at run time (src/config.ts; for Pool v2, INDEXER_POOL and INDEXER_ALLOWED_ORIGIN are
# enough). .dockerignore keeps .env, keystore/ and any .data/ snapshot out of the build context.
# The snapshot is written to /data, so a restart resumes instead of rescanning; mount a volume
# there and the container itself can run read-only.

FROM node:26-alpine
RUN npm install -g pnpm@11.1.2
WORKDIR /repo
COPY . .
RUN --mount=type=cache,id=shorproof-pnpm-store,target=/pnpm-store \
    pnpm install --frozen-lockfile --filter "@shorproof/indexer..." \
      --store-dir=/pnpm-store --network-concurrency=4 --fetch-timeout=600000 --fetch-retries=5 \
 && pnpm --filter @shorproof/indexer typecheck
RUN addgroup -S app && adduser -S app -G app && mkdir -p /data && chown app:app /data
USER app
WORKDIR /repo/services/indexer
ENV NODE_ENV=production INDEXER_PORT=8788 INDEXER_DATA_DIR=/data
VOLUME /data
EXPOSE 8788
# /health is 503 until the first sync matches the chain (a few minutes from an empty /data).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10m \
  CMD wget -q -O /dev/null "http://127.0.0.1:${INDEXER_PORT}/health" || exit 1
# tsx runs the TypeScript sources of the indexer and its workspace packages directly.
CMD ["node", "node_modules/tsx/dist/cli.mjs", "src/server.ts"]
